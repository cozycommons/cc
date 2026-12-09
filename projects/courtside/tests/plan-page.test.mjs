import {corrected} from './fixtures/swap-evidence.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {weekGrid,weekTotals,moveRows,moveGroups,longTerm,wireRows,availability,march,pileUp,forwardTest,tradeWatchRows,claimNote} from '../frontend/plan-page.js'
const data={week:{from:'2026-11-09',through:'2026-11-10'},
 grid:[{date:'2026-11-09',starts:7,slots:10,starting:['A']},{date:'2026-11-12',starts:1,slots:10,starting:['G']}],
 plan:{status:'ok',planned:[{date:'2026-11-09',starts:8},{date:'2026-11-12',starts:3}],gain:47,budget:{cap:7},
  steps:[{date:'2026-11-09',add:'Zach Edey',add_id:1,drop:"De'Andre Hunter",drop_id:2,gain:20,waivers:false}]},
 ir_moves:[{kind:'stash',add:{id:3,name:'Jalen Suggs'},drop:{id:4,name:'Jalen Green'},back:'2026-11-10',espn_only:true,next_week:-0.1,ros:4.8}],
 long_term:{hold_bar:20.5,ours:[{id:5,name:'Jared McCain',value:20.1,flags:['guarded hold','hold list']},{id:2,name:"De'Andre Hunter",value:20.7,flags:[]},
   {id:8,name:'Keegan Murray',value:21.8,flags:['hold list','IR']},{id:9,name:'Bam Adebayo',value:36.5,flags:['hold list']}],
  bets:[{id:3,name:'Jalen Suggs',value:25.7,injury:'OUT',back:'2026-11-10',games:71,points:1827.5}],
  stash:[{id:6,name:'Jimmy Butler III',value:30.0,injury:'OUT',back:'2027-01-02',games:48,playoff_games:15,points:1441}],
  wire:{weakest:{id:2,name:"De'Andre Hunter",value:24.6},rows:[{id:10,name:'Rudy Gobert',fantasy_team:"Team 4",rank:2,average:22.1,prior:34.3,value:33.8,vs:9.2}],
   score:{matured:0,pending:1,horizon_days:7}}}}
test('the week grid splits each day into ours, the plan and empty, and flags stream windows',()=>{
 const g=weekGrid(data)
 assert.deepEqual(g.map(d=>[d.ours,d.plan,d.empty,d.window]),[[7,1,2,false],[1,2,7,true]])
 assert.deepEqual(weekTotals(g),{starts:8,plan:3,empty:9,slots:20,windows:['Thu 7']})
})
test('a healthy IR release is labeled as a saved assumption',()=>{
 const rows=moveRows({...data,plan:{...data.plan,released:['Keegan Murray']}})
 assert.equal(rows[0].text,'Saved scenario assumes Keegan Murray leaves IR and is dropped');assert.equal(rows[1].text,"Add Zach Edey, drop De'Andre Hunter")
})
test('moves list the plan then IR moves, a stash marked for ESPN',()=>{
 const rows=moveRows(data)
 assert.equal(rows[0].text,"Add Zach Edey, drop De'Andre Hunter");assert.equal(rows[0].value,'+20.0 pts')
 assert.equal(rows[1].chip,'Do in ESPN');assert.equal(rows[1].value,'-0.1 next wk · +4.8/g')
})
test('long term splits the roster into core, stream spots and IR, and flags a healthy player wasting IR',()=>{
 const v=longTerm(data)
 assert.deepEqual([v.core.map(p=>p.id),v.stream.map(p=>p.id),v.ir.map(p=>[p.id,p.healthy])],[[5,9],[2],[[8,true]]])
 assert.equal(v.weakest.name,"De'Andre Hunter")   // McCain is guarded, so never the replacement.
})
test('pickups are priced from their start day; long absences are IR stashes',()=>{
 const v=longTerm(data,{basis_values:corrected(3)})
 assert.equal(v.now[0].state,'back Tue 11-10');assert.equal(Math.round(v.now[0].vs*10)/10,5)
 assert.equal(v.stash[0].playoff_games,15);assert.equal(v.pointsMax,1900)
})
test('a pickup we already dropped this season says so',()=>{
 const d=structuredClone(data);d.long_term.bets=[{...d.long_term.bets[0],dropped:['2026-11-03','2026-11-12']},{...d.long_term.bets[0],id:4,dropped:[]}]
 const v=longTerm(d,{basis_values:corrected(3,4)})
 assert.equal(v.now[0].had,'we dropped him 2× · last 11-12');assert.equal(v.now[1].had,null)
})
test('wire watch names the rival, the rank and stays unproven until scored',()=>{
 const w=longTerm(data).wire
 assert.equal(w.rows[0].detail,"Team 4 · 2nd-lowest · 22.1/g")
 assert.equal(w.score,'Unproven · first score 7 days after the first freeze')
 assert.equal(wireRows({weakest:null,rows:[],score:{matured:2,horizon_days:7,flagged:{dropped:1,of:4},rest:{dropped:3,of:60}}}).score,
  'Scored 2 days: flagged dropped 1/4 vs rest 3/60 within 7 days')
})
test('healthy IR names the saved points lost and leaves missing or zero costs unpriced',()=>{
 const view=cost=>longTerm({...data,long_term:{...data.long_term,ours:[{...data.long_term.ours[2],ir_points_lost:cost}]}}).ir[0]
 assert.equal(view(22).note,' (healthy, slot wasted · 22 pts lost)')
 assert.equal(view(null).note,' (healthy, slot wasted)')
 assert.equal(view(0).note,' (healthy, slot wasted)')
 const injured=longTerm({...data,long_term:{ours:[{...data.long_term.ours[2],flags:['IR','OUT'],ir_points_lost:22}]}}).ir[0]
 assert.equal(injured.note,'')
})
test('moves show this week and next week, each row dated',()=>{
 const g=moveGroups({...data,this_week:{from:'2026-11-03',through:'2026-11-08',gain:29.5,steps:[{date:'2026-11-04',add:'Cameron Johnson',add_id:7,drop:'Jalen Green',drop_id:4,gain:19.8,conditional:true}]}})
 assert.deepEqual(g.map(x=>x.title),['This week','Next week','IR'])
 assert.equal(g[0].detail,'11-03 – 11-08 · gain 29.5 · low case unknown · keep cost spent unknown');assert.equal(g[0].rows[0].when,'Wed 11-04');assert.equal(g[0].rows[0].chip,'if still there')
 assert.equal(g[1].rows[0].when,'Mon 11-09');assert.equal(g[1].detail,'11-09 – 11-10 · gain 47.0 · low case unknown · keep cost spent unknown')
 assert.equal(moveGroups(data)[0].empty,'No stream planned this week')
})

test('hold costs show only positive releases, highest first, and their first step',async()=>{
 const {holdCostRows}=await import('../frontend/plan-page.js')
 const rows=holdCostRows({as_of:'2026-11-10T15:30:00Z',hold_costs:[
  {id:1,name:'Other',tier:'value',cost:0},
  {id:2,name:'Draymond Green',tier:'pundit',expiry:'2026-11-12',cost:30.53,steps:[{date:'2026-11-10',add:'Scoot Henderson'}]},
  {id:3,name:'Small',tier:'shop',cost:2,steps:[]}]})
 assert.equal(rows.length,2)
 assert.equal(rows[0].text,'Draymond Green · pundit hold until 11-12 · costs +30.5 this week · would start: Add Scoot Henderson today')
 assert.deepEqual(holdCostRows({}),[])
})

test("keep-cost headings show all three prices",()=>{
 const g=moveGroups({this_week:{from:"2026-11-03",through:"2026-11-08",gain:30,pool_x08_gain:12,keep_cost_spent:4}})
 assert.match(g[0].detail,/gain 30.0 · low case 12.0 · keep cost spent 4.0/)
})
test('availability and pile-up are labeled display rows',()=>{
 assert.deepEqual(availability({availability:{share:.646,expected:26.7}}),{share:.646,league:null,text:'past seasons 65%',
  title:'games-missed-v2.1 (unproven): long-run share of team games played, from past seasons; 26.7/g after it'})
 assert.equal(availability({availability:{share:.672,league:.81}}).text,'past seasons 67% · league 81%')
 assert.equal(availability({}),null)
 const v=pileUp({long_term:{pile_up:{top:3,players:[{name:'Damian Lillard'}],windows:[{label:'Final',start:'2027-03-15',end:'2027-03-28',p_two_plus:.514,expected_out:1.6,unknown:1}]}}})
 assert.deepEqual(v.rows[0],{label:'Final',range:'03-15 – 03-28',p:.514,pct:'≥51% +1?',expected:1.6})
 assert.match(v.floor,/58%/)
 assert.deepEqual(v.names,['Lillard'])
})

test('forward test shows each bar window, open windows without an interval', () => {
 const v=forwardTest({long_term:{forward_test:{status:'pending',min_players:150,min_freeze_days:28,frozen:{days:3},
  windows:{'2w':{games:40,gap:-.002,interval:[-.004,.001]},'4w':{games:0}}}}})
 assert.equal(v.status,'pending')
 assert.deepEqual(v.rows.map(r=>[r.label,r.games,r.hi]),[['2w',40,.001],['4w',0,undefined]])
 assert.equal(v.scale,.01)
 assert.equal(forwardTest({}),null)
})

test('march bar: effective games against the league-average line, games by week',()=>{
 const m=march({march:{status:'ok',games:14,weeks:[4,3,4,3],effective_games:12,league_games:12.8,expected:480.4,edge:-32,term:-3.2}})
 assert.equal(m.text,'Mar 14 g · 480 pts');assert.equal(m.detail,'Mar 14 g 4/3/4/3 · 480 pts · keep -3.2')
 assert.equal(m.fill,12/16)
 const v=march({march:{status:'ok',games:14,weeks:[4,3,4,3],effective_games:12,league_games:12.8,expected:480.4,edge:-32,term:-0.6,
  weight:0.05,roster_chance:0.4,mix:{early:0.93,late:0.86}}})
 assert.equal(v.detail,'Mar 14 g 4/3/4/3 · 480 pts · mix ×0.93/0.86 · w 0.05 × 40% · keep -0.6')
 assert.equal(march({march:{status:'unknown: March schedule not cached'}}),null)
 assert.equal(march({}),null)
})
test('trade watch rows show status, games back and minutes against the 90% line',()=>{
 assert.equal(tradeWatchRows({trade_watches:{rows:[]}}),null)
 const row={id:1,give:{name:'Damian Lillard'},get:{name:'Evan Mobley'},partner:{name:'Team 1'},games_back:3,ratio:0.96,comparison:'us +5/week',caveats:[]}
 const v=tradeWatchRows({trade_watches:{normal:0.9,games_back:2,rows:[{...row,status:'ready',reason:'back on normal minutes'},
  {...row,id:2,status:'waiting: injured',ratio:null,games_back:0,reason:'Evan Mobley is OUT'}]}})
 assert.equal(v.line,0.75)
 assert.deepEqual([v.rows[0].tone,v.rows[0].pct,v.rows[0].fill,v.rows[0].verdict,v.rows[0].back],['success','96%',0.8,'whatif: us +5/week','3 of 2+ games back'])
 assert.deepEqual([v.rows[1].tone,v.rows[1].pct,v.rows[1].fill,v.rows[1].verdict],['muted','—',0,null])
})
test('a next-week waiver step reads as off waivers if unclaimed, with its free-agent fallback, sanity verdicts and skipped adds shown',()=>{
 const step={date:'2026-11-16',add:'Toumani Camara',add_id:11,drop:'Myles Turner',drop_id:12,gain:16.26,waivers:true,conditional:true,
  waiver:{note:'on waivers until Sun 8:00 AM PT, a free agent after only if no team claims him; a claim from us before then ranks 12 of 12, behind 11 teams'},
  if_claim_fails:[{add:'Scoot Henderson',drop:'Myles Turner',gain:14.33}],
  sanity:{add:{kind:'add',verdict:'caution',line:'sanity add Toumani Camara: … → caution'},drop:{kind:'drop',verdict:'clean',line:'…'}}}
 const plan={...data.plan,steps:[step],claims:1,gain_free_agents_only:89.4,fraud_skipped:[{name:'Jordan Poole',reason:'fraud watch 0.65 ≥ 0.6 (borrowed_role)'}]}
 const [row]=moveRows({...data,plan,ir_moves:[]})
 assert.equal(row.chip,'off waivers, uncertain');assert.equal(row.value,'+16.3 pts if unclaimed')
 assert.match(row.note,/behind 11 teams\. If a team claims him, the free-agent plan that day: \+ Scoot Henderson − Myles Turner \+14\.3/)
 assert.deepEqual(row.sanity.map(c=>[c.label,c.tone]),[['add caution','muted'],['drop clean','success']])
 const next=moveGroups({...data,plan,ir_moves:[]}).find(g=>g.title==='Next week')
 assert.match(next.detail,/free agents only \+89\.4 pts/);assert.equal(next.skipped.summary,"1 free agent skipped by autopilot's add rule");assert.deepEqual(next.skipped.rows,[{name:'Jordan Poole',reason:'fragile 0.65: borrowed role'}])
 assert.equal(claimNote({...step,waiver:null}),null)
})

test('stream lanes follow each spot through the week: who holds it and every start, given up or gained',async()=>{
 const {streamLanes,stepLines}=await import('../frontend/plan-page.js')
 const grid=['2026-11-16','2026-11-17','2026-11-18','2026-11-19'].map((date,i)=>({date,starts:5,slots:10,starting:i<3?['Jalen Green']:[]}))
 const steps=[{date:'2026-11-17',add:'Scoot Henderson',add_id:1,drop:'Jalen Green',drop_id:2,gain:14.8,skip:{reason:'Only 1 credited start'},credited_games:['2026-11-17'],sanity:{add:{kind:'add',verdict:'caution',line:'x'}}},
  {date:'2026-11-18',add:'Herbert Jones',add_id:3,drop:'Scoot Henderson',drop_id:1,gain:14,credited_games:['2026-11-19']}]
 const v=streamLanes({grid,plan:{steps}})
 assert.deepEqual(v.days,['Mon','Tue','Wed','Thu'])
 assert.equal(v.lanes.length,1)
 const [lane]=v.lanes
 assert.deepEqual(lane.segments.map(s=>[s.surname,s.from,s.to,s.kind]),[['JG',0,1,'ours'],['SH',1,2,'add'],['Jones',2,4,'add']])
 assert.deepEqual(lane.marks,['ours','gain',null,'gain']);assert.deepEqual(lane.hold,['ours','ours','ours',null])
 assert.equal(lane.before,3);assert.equal(lane.after,3)
 const [first]=stepLines({plan:{steps}})
 assert.equal(first.when,'Tue');assert.equal(first.gain,'+14.8');assert.equal(first.skip,'Only 1 credited start');assert.deepEqual(first.flags.map(f=>f.label),['add caution'])
 assert.equal(streamLanes({grid,plan:{steps:[]}}),null)
})
test('lost starts split the season by cause and color each day by whether adds were left',async()=>{
 const {lostStartsView}=await import('../frontend/plan-page.js')
 const v=lostStartsView({lost_starts:{totals:{bench_losses:78,projection:1124.1,fillable_projection:325.5,unknown_pricing:54},
  days:[{date:'2026-11-09',losses:[],empty:{empty_starts:4,adds_left:6}},{date:'2026-11-10',losses:[],empty:{empty_starts:2,adds_left:0}},
   {date:'2026-11-11',losses:[],empty:{empty_starts:0,adds_left:0}},{date:'2026-10-22',losses:[],empty:{empty_starts:8,adds_left:null}}]}})
 assert.equal(v.total,1202)
 assert.deepEqual(v.parts.map(p=>[p.key,p.pts]),[['bench',78],['fillable',326],['stuck',799]])
 assert.deepEqual(v.days.map(d=>d.kind),['fillable','stuck','none','unknown'])
 assert.equal(v.unpriced,54)
 assert.equal(lostStartsView({}),null)
})
