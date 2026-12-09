import test from 'node:test'
import assert from 'node:assert/strict'
import {refreshView,refreshFinished} from '../frontend/refresh-view.js'
// Clocks read in the viewer's zone; pin one so the expected times hold on any machine.
process.env.TZ='America/Los_Angeles'
const NOW=Date.parse('2026-11-06T20:00:00Z'),at=s=>new Date(NOW+s*1000).toISOString()
test('refresh shows each step, then the fresh time through the cooldown',()=>{
 assert.deepEqual(refreshView(undefined,{now:NOW}).disabled,false)
 assert.equal(refreshView(undefined,{now:NOW,pending:true}).label,'Refreshing…')
 assert.equal(refreshView({busy:true,step:'radar'},{now:NOW}).label,'Refreshing roster…')
 assert.equal(refreshView({busy:true,step:'simulation'},{now:NOW}).label,'Refreshing odds…')
 const done=refreshView({busy:false,result:'Done',finished_at:at(-10),retry_at:at(60)},{now:NOW})
 assert.equal(done.label,'Refreshed');assert.ok(done.disabled);assert.match(done.title,/Fresh ESPN reads at 11:59/);assert.match(done.title,/Next refresh after 12:01/)
 assert.equal(refreshView({result:'Done',finished_at:at(-200),retry_at:at(-80)},{now:NOW}).disabled,false)
 const failed=refreshView({result:'Failed',reason:'radar failed',retry_at:at(30)},{now:NOW})
 assert.equal(failed.state,'failed');assert.match(failed.title,/radar failed/)
 assert.equal(refreshView(undefined,{now:NOW,error:'ESPN read budget too low for a hard refresh today'}).label,'Not now')
 assert.ok(refreshView(undefined,{now:NOW,connected:false}).disabled)
})
test('feeds reload only after the requested run finishes',()=>{
 assert.equal(refreshFinished({busy:true,finished_at:at(5)},at(0)),false)
 assert.equal(refreshFinished({busy:false,finished_at:at(-5)},at(0)),false)
 assert.equal(refreshFinished({busy:false,finished_at:at(5)},at(0)),true)
 assert.equal(refreshFinished({busy:false,finished_at:at(5)},null),false)
})
