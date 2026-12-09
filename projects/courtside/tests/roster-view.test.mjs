import test from 'node:test'
import assert from 'node:assert/strict'
import {rosterRows,healthDetail,roleDetail} from '../frontend/roster-view.js'
const data={model:{availability:{ACTIVE:.97,DAY_TO_DAY:.6,OUT_next_game:0}},market:{shrink:.8},roster_review:[{id:1,name:'One',projection:30,injury:'ACTIVE',slot:0},{id:2,name:'Two',projection:40,injury:'DAY_TO_DAY',slot:12},{id:3,name:'Three',projection:50,injury:'OUT',slot:13}],available:[{id:4,name:'Free',status:'FREEAGENT',on_team:0,projection:20,injury:'ACTIVE'},{id:5,name:'Waiver',status:'WAIVERS',on_team:0,projection:100,injury:'ACTIVE'}]}
test('one per-game value uses captured v2 health and shrink, never missing input as zero',()=>{
 const rows=rosterRows(data,null)
 assert.equal(rows[0].v2,30*.97*.8);assert.equal(rows[1].v2,40*.6*.8);assert.equal(rows[2].v2,0)
 assert.equal(rosterRows({...data,model:null},null)[0].v2,null)
 assert.equal(rosterRows({...data,market:{}},null)[0].v2,null)
 assert.equal(rosterRows(data,null,true)[0].name,'Free');assert.equal(rosterRows(data,null,true).length,1)
})
test('cached minutes join by player id and health uncertainty stays explicit',()=>{
 const rows=rosterRows(data,{as_of:'2026-10-30',rows:[{id:2,minutes_history:[{minutes:4}],evidence:[]}]})
 assert.equal(rows[0].games.length,0);assert.equal(rows[1].games[0].minutes,4)
 assert.match(healthDetail(rows[0]),/missed \?/);assert.match(roleDetail(rows[0]),/unverified/)
 assert.match(roleDetail({injury_opening:['Other']}),/App rule · Role depends on Other out/)
})
import {healthyIR} from '../frontend/roster-view.js'
test('ACTIVE and day-to-day IR occupants are explicit conflicts',()=>{
 assert.equal(healthyIR({slot:13,health:'ACTIVE'}),true)
 assert.equal(healthyIR({slot:13,health:'DAY_TO_DAY'}),true)
 assert.equal(healthyIR({slot:13,health:'OUT'}),false)
})
import {eyeLines,eyeSwing} from '../frontend/roster-view.js'
test('eye test lines stay labelled and missing parts are skipped',()=>{
 const eye={minutes_trend:{minutes:31,espn_minutes:26,points:24,baseline:20,basis:'returning',games_missed:2},line:{total:226.5,open_total:220,spread:6.5,provider:'Book'},takes:[{creator:'Locked On Fantasy Basketball',stance:'add',label:'ahead',reason:'Starting.',published_at:'2026-11-02T18:00:00Z'}]}
 const lines=eyeLines(eye)
 assert.match(lines[0],/31\.0 min \(ESPN 26\.0\) · 24\.0 vs 20\.0 FPTS if playing · returning after 2 missed/)
 assert.match(lines[1],/O\/U 226\.5 \(opened 220\.0\) · spread ±6\.5 · Book/)
 assert.match(lines[2],/^Locked On .*: add \(ahead\) · Starting\./)
 assert.equal(eyeSwing(eye),1);assert.equal(eyeSwing({minutes_trend:{points:19,baseline:20}}),0);assert.equal(eyeSwing({minutes_trend:{points:17,baseline:20}}),-1)
 assert.deepEqual(eyeLines(undefined),[]);assert.deepEqual(eyeLines({takes:[]}),[])
 assert.deepEqual(eyeLines({judge_absence:{absence_kind:'paternity',start_date:'2026-11-06',expected_games:2,confidence:.9,source:'team'}}),['Judge (unproven): paternity from 2026-11-06 · 2 games · 90% · team'])
 assert.deepEqual(eyeLines({fraud_watch:{fragility:.532,flags:['borrowed_role','tiny_sample'],reasons:{borrowed_role:'+13.2 minutes while Banchero is out',tiny_sample:'Uptick rests on 2 games'}}}),['Fraud watch (unproven): fragility 53% · +13.2 minutes while Banchero is out · Uptick rests on 2 games'])
 assert.deepEqual(eyeLines({fraud_watch:{fragility:0,flags:[]}}),[])
 const reply={creator:'Small Guy',kind:'comment_reply',question:'Was trading Wagner for two guards a win?',stance:'hold',label:'ahead',reason:'Would have kept Wagner.',published_at:'2026-11-02T18:00:00Z'}
 assert.match(eyeLines({takes:[reply]})[0],/^Small Guy comment reply .*: hold \(ahead\) · Would have kept Wagner\. · asked: Was trading Wagner for two guards a win\?$/)
 assert.deepEqual(eyeLines({minutes_context:{minutes:28.4},hot_start:{points:20}}),[])  // Retired shadows draw nothing.
})

import {eyeTitle} from '../frontend/autopilot-view.js'
test('AI source provenance survives player details and autopilot eye-test tooltips',()=>{
 const take={creator:'League Winner Sports',source_labels:['AI-scripted','Aggregator'],stance:'sell',label:'confirming',reason:'Regression.',published_at:'2026-11-04T09:31:52Z'}
 assert.match(eyeLines({takes:[take]})[0],/League Winner Sports \(AI-scripted, Aggregator\)/)
 assert.match(eyeTitle({takes:[take]}),/League Winner Sports \(AI-scripted, Aggregator\) sell/)
})
