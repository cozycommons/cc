import test from 'node:test'
import assert from 'node:assert/strict'
import {lineupView,gameText,rosterRows,todayHealth,projectionBasis,weekGames} from '../frontend/roster-view.js'
import {riskRows} from '../frontend/risk-view.js'
import {routeFromHash} from '../frontend/matchup-navigation.js'
const game={state:'pre',opponent:'MIN',start:'2026-11-05T01:30Z'}
const today=(players,recommendations=[],extra={})=>({players,recommendations,conflicts:[],complete:false,...extra})
test('lineup counts empty starts and splits the engine plan into starts, sits and swaps',()=>{
 const rows=[{id:1,name:'Starter',slot:0,v2:30},{id:2,name:'Idle',slot:4,v2:20},{id:3,name:'Bench',slot:12,v2:40},{id:4,name:'Hurt',slot:13,v2:10,health:'OUT'}]
 const live=today([{id:1,slot:'PG',starter:true,game,target:'G'},{id:2,slot:'C',starter:true,game:null,target:'BENCH'},{id:3,slot:'BENCH',starter:false,game,target:'C'},{id:4,slot:'IR',starter:false,game,target:'IR'},{id:5,name:'New add',slot:'BENCH',starter:false,game:null,target:'BENCH',injury:'ACTIVE'}],
  [{name:'Starter',from:'PG',to:'G',actionable:true},{name:'Idle',from:'C',to:'BENCH',actionable:true},{name:'Bench',from:'BENCH',to:'C',actionable:true}])
 const v=lineupView(live,rows)
 assert.equal(v.status,'Not set');assert.deepEqual(v.empty.map(p=>p.name),['Idle'])
 assert.deepEqual(v.start.map(r=>r.name),['Bench']);assert.deepEqual(v.sit.map(r=>r.name),['Idle']);assert.equal(v.swaps,1)
 assert.deepEqual(v.players.map(p=>p.slot_name),['PG','C','BENCH','BENCH','IR'])
 assert.equal(v.players.find(p=>p.id===5).name,'New add','an ESPN player the radar has not captured still shows')
 assert.equal(lineupView(today([{id:1,slot:'PG',starter:true,game,target:'PG'}]),rows.slice(0,1)).status,'Set')
 assert.equal(lineupView(today([],[],{conflicts:[{reason:'x'}]}),[]).status,'Blocked')
 assert.equal(lineupView(today([],[],{complete:true}),[]).status,'Final')
})
test('without the ESPN today feed the lineup says unknown instead of guessing games',()=>{
 const v=lineupView(null,[{id:1,name:'A',slot:0},{id:2,name:'B',slot:12}])
 assert.equal(v.status,null);assert.deepEqual(v.empty,[]);assert.equal(v.players[1].starter,false)
 assert.equal(gameText(undefined),'?');assert.equal(gameText(null),'No game');assert.equal(gameText({state:'in',opponent:'BOS'}),'Live · BOS')
})
test('risks list healthy IR first, then injuries with provisional return dates, exits and falling minutes',()=>{
 const rows=[{id:1,name:'Fine',health:'ACTIVE',slot:0},{id:2,name:'Out',health:'OUT',slot:13,injury_report:{type:'Ankle',return_date:'2026-11-12'}},
  {id:3,name:'Stashed',health:'ACTIVE',slot:13,game},{id:4,name:'Questionable',health:'DAY_TO_DAY',slot:12,rest_risk:true,injury_report:{type:'Knee',return_date:'2026-11-05'}},
  {id:5,name:'Exits',health:'ACTIVE',slot:1,health_context:{possible_injury_exits:2}},{id:6,name:'Slide',health:'ACTIVE',slot:2}]
 const risks=riskRows(rows,{2:{first_back:'2026-11-10'}},{6:{minutes_trend:{points:15,baseline:20}}})
 assert.deepEqual(risks.map(r=>r.player.name),['Stashed','Out','Questionable','Exits','Slide'])
 assert.equal(risks[0].lines[0],'Healthy in IR with a game today')
 assert.equal(risks[1].lines[0],'Ankle · back Nov 10','the chip shows Out; the line names the injury and return');assert.equal(risks[1].provisional,true)
 assert.equal(risks[2].lines[0],'Knee · back-to-back','a day-to-day player gets no return date');assert.equal(risks[2].provisional,false)
 assert.equal(risks[3].lines[0],'2 possible injury exits');assert.equal(risks[4].lines[0],'▼ 15\u00a0pts a game lately, was\u00a020');assert.equal(risks[4].eyeTest,true)
 assert.equal(riskRows([{id:7,name:'Bare',health:'OUT',slot:13}])[0].lines[0],'Out','with no report the status stands in')
})
test('old Roster and Trades links open the one-story Home',()=>{
 for(const hash of ['#/roster','#/trades','#/radar','#/home'])assert.equal(routeFromHash(hash).view,'Home')
})

test("today's ESPN roster owns membership, slots and health; radar only adds evidence",()=>{
 const radar={model:{availability:{ACTIVE:1,DAY_TO_DAY:.5,OUT_next_game:0}},market:{shrink:1},
  roster_review:[{id:9,name:'Dropped starter',projection:40,injury:'ACTIVE',slot:0},{id:2,name:'Two',projection:30,injury:'ACTIVE',slot:1,schedule_context:{this_week:{games:2},next_week:{games:3}}}]}
 const live={players:[{id:2,name:'Two',slot:'SG',starter:true,game,injury:'OUT',target:'BENCH',projection:30,projection_source:'season_projection_average'},{id:7,name:'Replacement',slot:'PG',starter:true,game,injury:'ACTIVE',target:'PG',projection:20,projection_source:'season_projection_average'}],recommendations:[],conflicts:[]}
 const v=lineupView(live,rosterRows(radar,null,false,'',todayHealth(live)))
 assert.deepEqual(v.players.map(p=>p.id),[7,2],'the dropped starter the radar still lists never shows')
 const two=v.players.find(p=>p.id===2)
 assert.equal(two.health,'OUT');assert.equal(two.health_context.status,'OUT');assert.equal(two.v2,0,'v2 uses today\'s status')
 assert.equal(two.slot_name,'SG');assert.equal(weekGames(two),'2 games left this week · 3 next week')
 assert.deepEqual(v.empty.map(p=>p.id),[2],'an OUT starter is an empty start')
 assert.equal(projectionBasis(v.players),'ESPN season projection per game','only players who play label the basis')
 assert.equal(weekGames({}),'Weekly games not captured')
})

test('lineup story pairs each start with the sit it replaces and splits starting, bench and no game',async()=>{
 const {lineupStory,gameLine,todayBar}=await import('../frontend/roster-view.js')
 const pre={state:'pre',opponent:'MIN',start:'2026-11-05T01:30Z'}
 const v=lineupView(today([
  {id:1,name:'Starter One',slot:'PG',starter:true,game:pre,injury:'ACTIVE',projection:30},
  {id:2,name:'Hurt Starter',slot:'F',starter:true,game:pre,injury:'OUT',projection:40},
  {id:3,name:'Idle Starter',slot:'C',starter:true,game:null,injury:'ACTIVE',projection:25},
  {id:4,name:'Bench Big',slot:'BENCH',starter:false,game:pre,injury:'ACTIVE',projection:35},
  {id:5,name:'Bench Small',slot:'BENCH',starter:false,game:pre,injury:'ACTIVE',projection:20},
  {id:6,name:'Rest Day',slot:'BENCH',starter:false,game:null,injury:'ACTIVE',projection:28},
  {id:7,name:'Live One',slot:'G',starter:true,game:{state:'in',opponent:'BOS',detail:'4:20 - 3rd'},injury:'ACTIVE',projection:30,points:12}],
  [{name:'Bench Small',from:'BENCH',to:'C',actionable:true},{name:'Bench Big',from:'BENCH',to:'F',actionable:true},{name:'Idle Starter',from:'C',to:'BENCH',actionable:true},{name:'Hurt Starter',from:'F',to:'BENCH',actionable:true},{name:'Starter One',from:'PG',to:'G',actionable:false}]),[{id:4,name:'Bench Big',slot:12,team:3}])
 const s=lineupStory(v)
 assert.deepEqual(s.changes.map(c=>[c.start.name,c.sit.name,c.gain,c.locked]),[['Bench Big','Hurt Starter',35,false],['Bench Small','Idle Starter',20,false]],'best start replaces the weakest sit; out or no game counts 0')
 assert.deepEqual(s.moves.map(m=>[m.name,m.to]),[['Starter One','G']])
 assert.deepEqual([s.starting,s.bench,s.idle].map(g=>g.map(p=>p.id)),[[1,3,7,2],[4,5],[6]])
 assert.equal(s.high,35);assert.equal(s.gain,55,'net pregame gain across the plan')
 assert.deepEqual(todayBar(s.starting[2]),{value:12,scored:true,projection:30});assert.equal(todayBar(s.starting[1]).value,null)
 assert.equal(gameLine(s.bench[0]),`NOP vs MIN · ${new Date(pre.start).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'}).replace(/\s?([AP])M$/i,(m,x)=>x.toLowerCase())}`)
 assert.equal(gameLine(s.starting[2]),'vs BOS · Q3 4:20');assert.equal(gameLine(s.idle[0]),'No game')
})
