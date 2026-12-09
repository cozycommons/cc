import {corrected,twoStarts,withPath} from './fixtures/swap-evidence.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {dailyView,streamRows,deadlineValue,dayBars,scoreRows} from '../frontend/home-view.js'
// Clocks read in the viewer's zone; pin one off Pacific so the PT hints show on any machine.
process.env.TZ='America/New_York'
const now=Date.parse('2026-10-30T18:00:00Z')
test('daily swings grade only finished games, cap both tails and preserve unknown minutes',()=>{
 const day={state:'live',players:[Array.from({length:10},(_,i)=>({id:i,actual:i*4,expected:18,game:{state:i===9?'in':'post'},box:{min:20}})),[]]}
 const v=dailyView(day,0)
 assert.equal(v.swings.length,6);assert.ok(!v.swings.some(p=>p.id===9));assert.equal(v.games,9);assert.equal(v.available,10)
 assert.equal(dailyView({state:'final',players:[[{actual:0,injury:'OUT'}],[]]},0).games,'?')
})
const data=()=>({basis_values:corrected(1,2,3,4,5,6,7,8),as_of:new Date(now).toISOString(),rules:{remaining_matchup:3},roster_deadline:{deadline:new Date(now+3600000).toISOString()},market:{candidates:[{gain:12,add:{id:1,injury:'ACTIVE'},assessment:{chance_delta_pp:2}},{gain:100,add:{id:2,injury:'OUT'},assessment:{chance_delta_pp:20}},{gain:2,add:{id:3,injury:'ACTIVE'},assessment:{chance_delta_pp:3}}]}})
test('streams rank by paired win effect and health screen every incoming player',()=>{const d=data();d.market.candidates=d.market.candidates.map(withPath);assert.deepEqual(streamRows(d,now).rows.map(c=>c.add.id),[3,1])})
test('stale, no adds, locked, and blocked assessments never look like a hold',()=>{
 for(const change of [d=>d.stale=true,d=>d.rules.remaining_matchup=0,d=>d.roster_deadline.state='locked',d=>d.market.blocked_reason='IR conflict',d=>d.as_of='2026-10-01']){const d=data();change(d);const result=streamRows(d,now);assert.equal(result.rows.length,0);assert.ok(result.reason)}
 assert.equal(deadlineValue(data().roster_deadline,now).value,'1h 0m');assert.match(deadlineValue(data().roster_deadline,now).detail,/^\d+:00 [AP]M \(12:00 PM PT\)$/)
 assert.equal(deadlineValue(data().roster_deadline,now+3600001).value,'Locked')
})
test('healthy IR stays ACTIVE and missing projections block streams',()=>{
 const d=data();d.market.missing_projections=['Unknown'];assert.match(streamRows(d,now).reason,/Missing projections/)
 const result=dailyView({state:'final',lineup:[{left_out:[{id:1,name:'Healthy IR',reason:'ir',injury:'ACTIVE'}]},{}]},0)
 assert.equal(result.zeros[0].injury,'ACTIVE')
})

test('day bars use actuals once scored and hatch the forecast',()=>{
 const rows=dayBars([{date:'a',state:'final',actual:[9,8],counting_expected:[7,6]},{date:'b',state:'live',actual:[null,null],projection:[5,4]},{date:'c',state:'projected',actual:[0,0],baseline:[1,1]}],[{date:'c',expected:[3,2]}])
 assert.deepEqual(rows.map(r=>r.projected),[false,true,true])
 assert.deepEqual(rows.map(r=>r.values),[[9,8],[5,4],[3,2]])
 assert.deepEqual(dayBars([{date:'d',state:'projected'}])[0].values,[null,null])
})
test('a partial actual keeps the known side and leaves the day selectable',()=>{
 const [row]=dayBars([{date:'a',state:'live',actual:[30,null],projection:[40,50]}])
 assert.deepEqual(row.values,[30,50]);assert.deepEqual(row.hatched,[false,true]);assert.equal(row.projected,false)
})
test('a live final day keeps the projected finish on the score path',()=>{
 const rows=scoreRows([{date:'a',state:'final',actual:[9,8]},{date:'b',state:'live',actual:[5,4]}],[{date:'b',ours:30,theirs:25}])
 assert.deepEqual(rows.map(r=>[r.date,r.ours,r.state]),[['a',9,'final'],['b',30,'projected']])
 assert.deepEqual(scoreRows([{date:'a',state:'final',actual:[9,8]},{date:'b',state:'live',actual:[5,4]}],[]).map(r=>r.ours),[9,14])
})
test('score path accumulates actuals then appends only later forecast dates',()=>{
 const rows=scoreRows([{date:'a',state:'final',actual:[9,8]},{date:'b',state:'final',actual:[1,2]},{date:'c',state:'projected',actual:[0,0]}],[{date:'b',ours:99,theirs:99},{date:'c',ours:20,theirs:15}])
 assert.deepEqual(rows.map(r=>[r.date,r.ours,r.theirs,r.state]),[['a',9,8,'final'],['b',10,10,'final'],['c',20,15,'projected']])
 assert.deepEqual(scoreRows([{date:'a',state:'final',actual:[null,null]},{date:'b',state:'final',actual:[1,2]}],[]),[])
})

test('a graded zero appears once, in swings',()=>{
 const day={state:'final',players:[[{id:1,name:'Dejounte Murray',actual:0,expected:39},{id:2,name:'Keegan Murray',actual:0}]],lineup:[{left_out:[{id:3,name:'Injured Guy',reason:'ir',actual:0}]}]}
 const view=dailyView(day,0)
 assert.deepEqual(view.swings.map(p=>p.id),[1])
 assert.deepEqual(view.zeros.map(p=>p.id),[2,3])
})

test('started days retain saved projections separately from actuals and counting expectations',()=>{
 const [row]=dayBars([{date:'a',state:'live',actual:[30,20],counting_expected:[35,25],projection:[40,50]}])
 assert.deepEqual(row.values,[30,20]);assert.deepEqual(row.expected,[35,25]);assert.deepEqual(row.projection,[40,50])
 assert.deepEqual(dayBars([{date:'b',state:'final',actual:[10,20]}])[0].projection,[null,null])
})
test('only a live side below its projection is still pending',()=>{
 assert.deepEqual(dayBars([{date:'a',state:'live',actual:[35,60],projection:[284,50]}])[0].pending,[true,false])
 assert.deepEqual(dayBars([{date:'b',state:'live',actual:[30,null],projection:[40,50]}])[0].pending,[true,false])
 assert.deepEqual(dayBars([{date:'c',state:'final',actual:[10,20],projection:[40,50]}])[0].pending,[false,false])
 assert.deepEqual(dayBars([{date:'d',state:'live',actual:[10,20]}])[0].pending,[false,false])
})

test('shadow pickup rows preserve matchup ranking, render pairs and health screen every add',()=>{
 const d=data(),single=(id,gain,matchup)=>({kind:'single',adds:[{id,injury:'ACTIVE'}],drops:[{id:10}],gain,matchup_gain:matchup,after_matchup_gain:gain-matchup})
 const current=withPath(single(1,5,10)),later=withPath(single(2,80,0)),pair=withPath({...single(3,20,8),kind:'pair',adds:[{id:3,injury:'ACTIVE'},{id:4,injury:'ACTIVE'}]})
 d.pickup_assessment={version:'schedule-swap-v2',candidates:[current,pair,later]}
 current.assessment={chance_delta_pp:1};pair.assessment={chance_delta_pp:9}
 assert.deepEqual(streamRows(d,now).rows,[current,pair,later])
 pair.adds[1].injury='DAY_TO_DAY'
 assert.deepEqual(streamRows(d,now).rows,[current,later])
 d.pickup_assessment.blocked_reason='Remaining matchup acquisitions unverified'
 assert.match(streamRows(d,now).blockedReason,/unverified/)
 assert.equal(streamRows(d,now).reason,null)
 assert.equal(streamRows(d,now).shadow,false)
 assert.deepEqual(streamRows(d,now).rows,[])
 delete d.pickup_assessment // A failed shadow refresh omits the optional surface.
 assert.equal(streamRows(d,now).reason,null)
 assert.deepEqual(streamRows(d,now).rows,[])
})
test('streams stay fresh until the radar refresh is overdue',()=>{
 const d=data();d.as_of=new Date(now-2700000).toISOString();d.fresh_until=new Date(now+900000).toISOString()
 assert.equal(streamRows(d,now).reason,null)
 d.fresh_until=new Date(now-60000).toISOString();assert.equal(streamRows(d,now).reason,'Snapshot stale')
 delete d.fresh_until;assert.equal(streamRows(d,now).reason,'Snapshot stale')
})

test('This matchup hides when closed or empty, and Hold shows only beside a swap',async()=>{
 const {streamSection}=await import('../frontend/home-view.js')
 assert.deepEqual(streamSection({rows:[],reason:'Daily add deadline passed'}),{rows:false,shown:false},'after the add lock: no section, no 0 / 0 pp Hold')
 assert.deepEqual(streamSection({rows:[],reason:null}),{rows:false,shown:false},'no swap beats holding')
 assert.deepEqual(streamSection({rows:[{}],reason:null}),{rows:true,shown:true})
 assert.equal(streamSection({rows:[],reason:'Snapshot stale'}).shown,true,'failures still report')
 assert.equal(streamSection({rows:[],reason:null,blockedReason:'planner'}).shown,true)
 assert.equal(streamSection({rows:[],reason:'No adds remaining'},'radar down').shown,true)
 assert.equal(streamSection({rows:[],reason:'Snapshot stale'},null,true).shown,false,'past the lock a stale snapshot changes nothing today')
 assert.equal(streamSection({rows:[],reason:'Snapshot stale'},'radar down',true).shown,true,'a feed error still reports')
})
test('an empty start before the lock names the fill and marks only that exact swap',async()=>{
 const {emptyStart,fillsEmptyStart,streamSection}=await import('../frontend/home-view.js')
 const hole={deadline:new Date(now+3600000).toISOString(),out:[{id:7,name:'Jalen Johnson'}],empty_starts:1,command:"courtside swap --add 'Myles Turner' --drop 'Melton'",
  step:{add:{id:1,name:'Myles Turner'},drop:{id:2,name:"De'Anthony Melton"},gain:24.92}}
 const date='2026-10-30',line=emptyStart({date,basis_values:corrected(1),empty_start:hole,add_plan:{plan:{steps:[twoStarts({...hole.step,effective_date:date})]}}},now)
 assert.equal(line.text,'Jalen Johnson is OUT today: 1 empty start, no bench player can cover.')
 assert.equal(line.fill,"Add Myles Turner, drop De'Anthony Melton fills it (+24.9 credited pts today).")
 assert.ok(fillsEmptyStart(line,[{id:1}],[{id:2}]));assert.ok(!fillsEmptyStart(line,[{id:1}],[{id:3}]))
 assert.equal(emptyStart({empty_start:hole},now+3600001),null)
 assert.ok(streamSection({rows:[],reason:null},null,false,line).shown)
})

test('form-v1 rows join the planner rows by the same key, once per package and only for the same snapshot',async()=>{
 const {formLine,snipeLine}=await import('../frontend/home-view.js')
 const d=data(),row=(id,matchup,drop=10)=>withPath({kind:'single',adds:[{id,name:`P${id}`,injury:'ACTIVE'}],drops:[{id:drop}],gain:matchup,matchup_gain:matchup,after_matchup_gain:0})
 d.pickup_assessment={version:'schedule-swap-v2',candidates:[row(1,10),row(2,4)]}
 const form={as_of:d.as_of,ranking:'this_matchup_first',rows:[row(8,30),row(5,8),row(2,6),{...row(6,0),after_matchup_gain:-1},{...row(7,20),adds:[{id:7,injury:'OUT'}]}],
  players:{5:{projection:null,last5:33.6,last5_games:5,days15:26.4,days15_games:8,games_left:1}},
  snipe:{rival_adds_24h:3,players:{5:{percent_owned:7.4,percent_change:1.6,label:'rising · active league'},2:{percent_owned:3,percent_change:0.2,label:'steady'}}}}
 const rows=streamRows(d,now,form).rows
 assert.deepEqual(rows.map(c=>[c.adds[0].id,!!c.form,c.form_gain??null]),[[1,false,null],[8,true,null],[5,true,null],[2,false,6]],'a planner row leads; form rows rank among the rest')
 assert.deepEqual(streamRows(d,now,{...form,as_of:'2026-10-01'}).rows.map(c=>c.adds[0].id),[1,2],'another capture adds nothing')
 const held={...d,add_plan:{basis:{holds:[11]}},guarded_holds:{rows:[{player:{id:12}}]}},pair=c=>({...c,drops:[{id:10},{id:11}]})
 assert.deepEqual(streamRows(held,now,{...form,rows:[pair(row(8,30)),{...row(5,8),drops:[{id:12}]}]}).rows.map(c=>c.adds[0].id),[1,2],'a row that drops a held or guarded player is no pickup')
 assert.equal(formLine({id:5,name:'Cam Spencer'},form).text,'proj — · form 33.6')
 assert.equal(formLine({id:9},form),null)
 assert.equal(snipeLine({id:5,name:'Cam Spencer'},form.snipe).chip,'rising · active league')
 assert.match(snipeLine({id:5,name:'Cam Spencer'},form.snipe).detail,/owned 7% · \+1\.6 ESPN % change · 3 rival adds in 24h/)
 assert.equal(snipeLine({id:2,name:'P2'},form.snipe).chip,null)
})
