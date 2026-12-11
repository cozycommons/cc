import test from 'node:test'
import assert from 'node:assert/strict'
import {checkRows,stepNote,stepWhy,holdRows,biasSeries,runDays,planSeries,bestCurve,hindsightSummary,tone,eyeSteps,eyeKey,eyeMarks,eyeTitle,eyeRecord,callTone,autopilotLine} from '../frontend/autopilot-view.js'
// Clocks read in the viewer's zone; pin one off Pacific so the PT hints show on any machine.
process.env.TZ='America/New_York'
test('hold bar scales to the larger of values and bars and marks players the FA bias would hold',()=>{
 const view=holdRows({bar:50,what_if:{bar:20,held:[2]},players:[{id:1,value:40,hold:true},{id:2,value:21,hold:false}]})
 assert.equal(Math.round(view.bar),Math.round(50/52.5*100));assert.ok(view.whatIf.pct<view.bar)
 assert.deepEqual(view.rows.map(r=>r.flips),[false,true]);assert.equal(view.held,1);assert.equal(view.droppable,1)
 assert.equal(holdRows(null),null);assert.equal(holdRows({players:[]}),null)
})
test('bias series keeps the 30-game floor visible even with few games',()=>{
 const s=biasSeries([{n:16,estimate:4.6},{n:76,estimate:5.4}])
 assert.equal(s.games,76*1.1);assert.equal(biasSeries([{n:5,estimate:1}]).games,33);assert.equal(biasSeries([]),null)
})
test('runs group by Pacific date oldest first; plans keep only the latest matchup',()=>{
 assert.deepEqual(runDays([{date:'2026-11-04'},{date:'2026-11-03'},{date:'2026-11-04'}]).map(d=>[d.date,d.rows.length]),[['2026-11-03',1],['2026-11-04',2]])
 const s=planSeries([{matchup:2,gain:9,captured_at:'2026-11-01T00:00Z'},{matchup:3,gain:10,captured_at:'2026-11-02T00:00Z'},{matchup:3,gain:20,captured_at:'2026-11-03T00:00Z'}])
 assert.equal(s.rows.length,2);assert.equal(s.x(s.rows[1]),100);assert.equal(planSeries([{matchup:3,gain:1,captured_at:'x'}]),null)
})
test('adds curve picks the flex series with the best gain',()=>{
 const c=bestCurve([{flex_slots:1,adds_used:0,gain:0},{flex_slots:1,adds_used:1,gain:30},{flex_slots:2,adds_used:0,gain:0},{flex_slots:2,adds_used:1,gain:40}])
 assert.equal(c.peak.gain,40);assert.equal(c.rows.length,2)
})
test('hindsight counts only settled steps and leaves unverified ones out',()=>{
 const h=hindsightSummary([{delta:5,settled:true},{delta:-3,settled:true},{delta:9,settled:false},{delta:null,settled:true}])
 assert.deepEqual([h.settled,h.right,h.net,h.top],[2,1,2,9])
})
test('status tones name design tokens',()=>{
 assert.equal(tone('shadow_swap'),'away');assert.equal(tone('mystery'),'muted')
})
test('eye-test notes join by run and mark holds',()=>{
 const steps=eyeSteps({steps:[{recorded_at:'a',add_id:1,drop_id:2,effective_date:'d',call:'caution'},{recorded_at:'a',add_id:3,drop_id:4,effective_date:'d',call:'quiet'}]})
 assert.equal(steps.get(eyeKey('a',1,2,'d')).call,'caution');assert.equal(steps.get(eyeKey('a',3,4,'d')).call,'quiet');assert.equal(eyeSteps(null).size,0)
 assert.equal(eyeMarks({swing:-1,takes:[{}]}),'▼“');assert.equal(eyeMarks({swing:0,takes:[]}),'');assert.equal(callTone('agrees'),'success')
 assert.match(eyeTitle({swing:1,points:24,baseline:20,takes:[{creator:'Small Guy',stance:'hold',label:'ahead'}]}),/24\.0 vs 20\.0.*Small Guy hold/)
 assert.deepEqual(eyeRecord({summary:{caution:{steps:1,settled:1,add_won:0,mean_delta:-6},quiet:{steps:0}}}).map(r=>r.call),['caution'])
})
test('readiness reads in plain words from the backend details, and unparsed details show verbatim',()=>{
 // Details exactly as autopilot.readiness() writes them on 2026-11-04.
 const checks=[
  {name:'fa_bias',ok:false,detail:'Latest run: FA bias thin (n=76, dates=2; need 30 and 3); live would refuse every swap'},
  {name:'shadow_runs',ok:false,detail:'1 of 6 shadow runs over 1 of 2 Pacific days since the last code or config change (code 77c8dc731509bc99; last change 2026-11-04T19:10)'},
  {name:'planner',ok:true,detail:'80% pool sensitivity evaluated on 1 of 1 counted runs'},
  {name:'injury_feed',ok:true,detail:'Latest run 2026-11-04T23:11 (shadow_swap): injury feed ok'},
  {name:'hold_list',ok:true,detail:"Hold list 6 computed 3.7 h ago by the latest run; fresh means the latest run's, under 24 h old"},
  {name:'mode',ok:true,detail:'Mode shadow'},{name:'halt',ok:true,detail:'No kill switch and no active halt'},
  {name:'halt',ok:false,detail:'Halted: unresolved swap'},{name:'new_check',ok:false,detail:'Something new'}]
 const rows=checkRows({checks})
 assert.deepEqual(rows.map(r=>r.label),['Free-agent correction','Shadow runs','Cautious estimate','Injury feed','Keep list','Mode','Stop switch','Stop switch','new check'])
 assert.equal(rows[0].text,'2 of 3 game days (76 games, enough). Live blocks every swap until then.')
 assert.equal(rows[1].text,'1 of 6, over 1 of 2 days. A code or settings change restarts the count.')
 assert.equal(rows[2].text,'free agents cut 20%, checked on 1 of 1 shadow runs')
 assert.match(rows[3].text,/^read \d+:\d\d [AP]M \(3:11 PM PT\)$/)
 assert.equal(rows[4].text,'from the latest run, 3.7 h old (limit 24 h)')
 assert.equal(rows[5].text,'shadow: decides, submits nothing');assert.equal(rows[6].text,'not tripped')
 assert.equal(rows[7].text,'Halted: unresolved swap','a failing stop switch keeps its own words');assert.equal(rows[8].text,'Something new')
 assert.deepEqual(rows.map(r=>r.ok),checks.map(c=>c.ok),'wording never changes pass or fail')
})
test('the swap note says what happened, what it gains and why live would wait',()=>{
 const run={status:'shadow_swap',mode:'shadow',recorded_at:'2026-11-04T23:11:25Z',step:{add:{name:'Myles Turner'},drop:{name:"De'Anthony Melton"}},
  gain:{step:32.67,pool_x08_step:17.7,credited_starts:1},fa_bias:{status:'thin'},reason:'raw'}
 assert.match(stepNote(run,'2026-11-08'),/^Shadow run \d+:\d\d [AP]M \(3:11 PM PT\), nothing submitted: would add Myles Turner, drop De'Anthony Melton\. \+1 start that counts, about \+33 pts through Sun \(\+18 if free agents are 20% overrated\)\. De'Anthony Melton isn't on the keep list\. Live would block this for now: too little history to correct free-agent projections\.$/)
 assert.equal(stepWhy(run),"Shadow run, nothing submitted. +1 start that counts. De'Anthony Melton isn't on the keep list. Live would block this for now: too little history to correct free-agent projections.")
 const live={...run,status:'swapped',mode:'live',fa_bias:{status:'ok'},gain:{...run.gain,credited_starts:2}}
 assert.match(stepNote(live,null),/added Myles Turner, dropped De'Anthony Melton\. \+2 starts that count, about \+33 pts through matchup end/);assert.doesNotMatch(stepNote(live),/Live would block/)
 assert.match(stepNote({...run,status:'skip',reason:'pool_x08: too small'}),/^Autopilot skip .*: Myles Turner for De'Anthony Melton · pool_x08: too small$/)
})
test('autopilot folds to one plain line: what it may do, safety checks',()=>{
 const readiness={checks:[{ok:true},{ok:true},{ok:false}]}
 assert.equal(autopilotLine({mode:'shadow',readiness,fa_bias:[{status:'thin',estimate:2}]}),'Practice only · 2 of 3 checks pass')
 assert.equal(autopilotLine({mode:'live',readiness,fa_bias:[{status:'ok',estimate:2.04}],halt:{halted:true}}),'Stopped · 2 of 3 checks pass')
 assert.equal(autopilotLine(null),null)
})
