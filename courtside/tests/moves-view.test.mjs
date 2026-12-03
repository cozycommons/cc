import {twoStarts,withPath} from './fixtures/swap-evidence.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {poolView,permutations,doStep,spread,OVERRATE,fitScale,markOf,oneDecimal} from '../frontend/moves-view.js'
import {playerAxes,AXES,SCALE} from '../frontend/axes-view.js'
process.env.TZ='America/New_York'
const NOW=Date.parse('2026-11-06T18:00:00Z')
const games=(...f)=>f.map((fpts,i)=>({date:`2026-10-${10+i}`,minutes:24,fpts}))
const fa=(id,name,projection,extra={})=>({id,name,projection,status:'FREEAGENT',injury:'ACTIVE',...extra})
const ours=(id,name,projection)=>({id,name,projection,status:'ONTEAM',injury:'ACTIVE'})
function radar(over={}){
 return {date:'2026-11-06',as_of:'2026-11-06T17:55:00Z',fresh_until:'2026-11-06T18:30:00Z',model:{shrink:{factor:1},availability:{ACTIVE:1}},
  roster_deadline:{date:'2026-11-06',deadline:'2026-11-07T00:00:00Z',state:'open'},
  available:[fa(1,'High Upside',30),fa(2,'Steady Guy',40),fa(3,'Thin Sample',20),fa(9,'Not In Pool',50)],
  roster_review:[ours(10,'Our Low',20),ours(11,'Our Mid',30),ours(12,'Our High',45),ours(13,'Our Top',50)],
  basis_values:{source:'autopilot',values:{1:22,2:28,3:21,9:40,10:21,11:29,12:44,13:49}},
  denylist:[{id:3,name:'Thin Sample'}],guarded_holds:{rows:[{player:{id:10,name:'Our Low'}}]},
  add_plan:{version:'add-path-v1.2',budget:{cap:6,used:4,remaining:2},basis:{holds:[10,11,12,13]},pool:{candidates:[1,2,3]},
   baseline:{days:[{date:'2026-11-06',points:100,credited_starts:8},{date:'2026-11-07',points:90,credited_starts:7}]},
   plan:{gain:0,steps:[],days:[{date:'2026-11-06',points:100,credited_starts:8},{date:'2026-11-07',points:90,credited_starts:7}]},curve:[{adds_used:0,gain:0,credited_start_gain:0}]},
  pickup_assessment:{candidates:[]},...over}
}
const eye={recent_fpts:{1:games(10,40,15,45,20),2:games(27,29,28,28,30),3:games(30)},players:{1:{fraud_watch:{fragility:.5,flags:['tiny_sample']}}},fraud_watch:{status:'ok'}}

test('pool band is ±1 SE of the last 10 played games and needs three',()=>{
 assert.equal(spread(games(30,31)),null)
 const s=spread([...games(10,20,30),{date:'x',dnp:true,fpts:null}])
 assert.equal(s.games,3);assert.equal(s.sd,10);assert.equal(s.se,10/Math.sqrt(3))
})
test('pool puts free agents and our weakest on one scale, sorted by autopilot value, with tags',()=>{
 const v=poolView(radar(),{eye})
 const names=v.rows.map(r=>r.player.name)
 // The number is the dot: Steady Guy's 28 outranks High Upside's 22 however wide his range; 9 is not a candidate.
 assert.equal(names[0],'Our High');assert.ok(!names.includes('Our Top'));assert.ok(names.indexOf('Steady Guy')<names.indexOf('High Upside'))
 assert.deepEqual(v.rows.map(r=>r.value),[...v.rows.map(r=>r.value)].sort((a,b)=>b-a))
 assert.ok(!names.includes('Not In Pool'))
 assert.deepEqual(v.rows.filter(r=>r.ours).map(r=>r.player.name).sort(),['Our High','Our Low','Our Mid'])
 const hi=v.rows.find(r=>r.player.id===1),thin=v.rows.find(r=>r.player.id===3)
 assert.ok(hi.low<hi.value&&hi.high>hi.value&&hi.value===22)
 assert.equal(thin.low,thin.high);assert.equal(thin.se,null)
 assert.ok(Math.abs(hi.high-hi.low-2*spread(eye.recent_fpts[1]).se)<1e-9)
 assert.deepEqual(hi.tags.map(t=>t.key),['fragile','overrated'])
 assert.deepEqual(thin.tags.map(t=>t.key),['denied'])
 assert.deepEqual(v.rows.find(r=>r.player.id===10).tags.map(t=>t.key),['guarded'])
 assert.deepEqual(v.rows.find(r=>r.player.id===2).tags.map(t=>t.key),['overrated'])
 assert.ok(40-28>=OVERRATE)
 assert.ok(v.scale.min<=Math.min(...v.rows.map(r=>r.value))&&v.scale.max>=Math.max(...v.rows.map(r=>r.value)))
 // One mark per row: Fragile beats ESPN +N; ours shows Guarded, never Held.
 assert.equal(hi.mark.key,'fragile');assert.equal(hi.mark.text,'Fragile')
 assert.equal(v.rows.find(r=>r.player.id===10).mark.key,'guarded');assert.equal(v.rows.find(r=>r.player.id===11).mark,null)
})
test('a free agent who cannot play sinks with an Out tag and return date, never a Riser',()=>{
 const r=radar();r.available[1]={...r.available[1],injury:'OUT',injury_report:{return_date:'2026-11-10'}}
 const breakouts={rows:[{id:2,signal:true,opportunity:30,baseline:20},{id:1,signal:true,opportunity:30,baseline:20}]}
 const v=poolView(r,{eye,breakouts}),out=v.rows.at(-1)
 assert.equal(out.player.name,'Steady Guy');assert.ok(out.out)
 assert.deepEqual(out.tags.map(t=>t.key),['out','overrated']);assert.match(out.tags[0].text,/^Out · back Tue$/)
 assert.ok(v.rows.find(x=>x.player.id===1).tags.some(t=>t.key==='riser'),'an ACTIVE riser keeps his tag')
 assert.equal(out.mark.text,'Out Tue')
})
test('form-v1 reaches the pool only as a Form tag on flagged free agents',()=>{
 const form={flagged:[1],players:{1:{last5:31.4,last5_games:5,projection:24},2:{last5:29,last5_games:5,projection:40}}}
 const v=poolView(radar(),{eye,form})
 assert.equal(v.rows.find(x=>x.player.id===1).tags.find(t=>t.key==='form').text,'Form 31')
 assert.ok(!v.rows.find(x=>x.player.id===2).tags.some(t=>t.key==='form'),'unflagged: no tag')
})
test('a hold plan does not present unverified per-game swaps',()=>{
 const v=permutations(radar(),null,{eye,now:NOW})
 assert.equal(v.cards[0].key,'hold');assert.ok(v.cards[0].recommended);assert.equal(v.cards[0].left,2)
 assert.deepEqual(v.cards.map(c=>c.key),['hold'])
})
test('a gaining plan leads, hold follows, priced alternatives rank by points on one scale',()=>{
 const step={effective_date:'2026-11-06',add:{id:1,name:'High Upside',team:1},drop:{id:11,name:'Our Mid',team:2},gain:12}
 const r=radar({pickup_assessment:{candidates:[
  {adds:[{id:1,name:'High Upside'}],drops:[{id:11,name:'Our Mid'}],acquisitions:1,matchup_gain:12,assessment:{chance_delta_pp:3},days:[{date:'2026-11-06',gain:8}]},
  {adds:[{id:2,name:'Steady Guy'}],drops:[{id:11,name:'Our Mid'}],acquisitions:1,matchup_gain:6,days:[{date:'2026-11-06',gain:-1},{date:'2026-11-07',gain:7}]}]}})
 r.add_plan.plan={gain:20,steps:[twoStarts(step)],days:[{date:'2026-11-06',points:120,credited_starts:9},{date:'2026-11-07',points:90,credited_starts:7}]}
 r.pickup_assessment.candidates=r.pickup_assessment.candidates.map(withPath)
 r.add_plan.curve=[{adds_used:0,gain:0,credited_start_gain:0},{adds_used:1,gain:20,credited_start_gain:1},{adds_used:2,gain:14,credited_start_gain:2}]
 const v=permutations(r,null,{eye,now:NOW})
 assert.deepEqual(v.cards.map(c=>c.key),['plan','hold','swap:2:11'])
 assert.equal(v.cards[0].pp,3);assert.deepEqual(v.cards[0].days.map(d=>d.n),[1,0]);assert.equal(v.cards[0].left,1)
 assert.equal(v.cards[0].pct,100);assert.equal(v.cards[2].pct,30);assert.equal(v.cards[1].pct,0)
 const d=doStep(r,null,NOW)
 assert.equal(d.action,'swap');assert.equal(d.step.add.name,'High Upside');assert.equal(d.lock,Date.parse('2026-11-07T00:00:00Z'));assert.equal(d.locked,false)
 assert.equal(doStep(radar(),null,NOW).action,'hold')
})
test('rotating spots tag our lowest in the pool and name the spot on the plan card',()=>{
 const r=radar()
 r.add_plan.basis={holds:[12,13],rotating:{version:'rotating-spots-v1',spots:2,players:[10,11],droppable:[10,11]}}
 r.add_plan.plan={gain:20,steps:[twoStarts({effective_date:'2026-11-06',add:{id:1,name:'High Upside',team:1},drop:{id:11,name:'Our Mid',team:2,rotating:2},gain:20})],
  days:[{date:'2026-11-06',points:120,credited_starts:9},{date:'2026-11-07',points:90,credited_starts:7}]}
 const rows=poolView(r,{eye}).rows,mid=rows.find(x=>x.player.id===11),top=rows.find(x=>x.player.id===12)
 assert.ok(mid.tags.some(t=>t.key==='rotating'&&t.text==='Rotating'&&/spot 2 of 2: droppable/.test(t.title)))
 assert.ok(!mid.tags.some(t=>t.key==='held')&&!top.tags.some(t=>t.key==='rotating'))
 assert.ok(permutations(r,null,{eye,now:NOW}).cards.find(c=>c.key==='plan').flags.includes('spot:2'))
})
test('axes keep one order and fixed scales; fragile is the worse-is-higher axis',()=>{
 const a=playerAxes({id:1},{radar:radar(),eye:{...eye,players:{1:{fraud_watch:{fragility:.5,flags:['tiny_sample']},minutes_trend:{minutes:30,espn_minutes:26},takes:[{stance:'buy',creator:'Small Guy'}]}}}})
 assert.deepEqual(a.map(x=>x.key),AXES.map(x=>x.key))
 const by=Object.fromEntries(a.map(x=>[x.key,x]))
 assert.equal(by.value.value,22/SCALE.value);assert.equal(by.minutes.value,30/SCALE.minutes);assert.equal(by.minutes.tone,'up')
 assert.equal(by.form.value,26/SCALE.form);assert.equal(by.health.value,1);assert.equal(by.fragile.value,.5);assert.ok(by.fragile.worse)
 assert.equal(by.pundits.value,1);assert.equal(by.pundits.source,'Small Guy');assert.equal(by.games.value,null)
 // Unknown stays empty, never zero; an unflagged player under a running fraud watch reads 0.
 const b=Object.fromEntries(playerAxes({id:2},{radar:radar(),eye}).map(x=>[x.key,x]))
 assert.equal(b.fragile.value,0);assert.equal(b.pundits.value,null)
 const c=Object.fromEntries(playerAxes({id:77,private_ppg:80},{}).map(x=>[x.key,x]))
 assert.equal(c.value.value,1);assert.equal(c.value.source,'Courtside v2 per game');assert.equal(c.fragile.value,null)
})
test('the pool scale fits the values in round steps, at most three intervals',()=>{
 const r=value=>({value})
 // The live pool: 16.6-22.6 with a 1.5 pad reads 15-25, not 0-40.
 assert.deepEqual(fitScale([22.6,21.5,21,19.9,17.5,17,16.9,16.6].map(r)),{min:15,max:25,ticks:[15,20,25]})
 assert.deepEqual(fitScale([r(9),r(27)]),{min:0,max:40,ticks:[0,20,40]})
 assert.deepEqual(fitScale([r(20)]),{min:19,max:21,ticks:[19,20,21]})
 assert.deepEqual(fitScale([r(0.5)]),{min:0,max:2,ticks:[0,1,2]})
 assert.deepEqual(fitScale([]),{min:0,max:10,ticks:[0,5,10]})
})
test('a row shows one mark by priority: Out, Fragile, Guarded or Rotating, Riser, ESPN +N; never Held',()=>{
 const t=(...keys)=>keys.map(key=>({key,text:key}))
 assert.equal(markOf(t('overrated','riser','fragile','out')).key,'out')
 assert.equal(markOf(t('overrated','riser','fragile')).key,'fragile')
 assert.equal(markOf(t('overrated','riser','rotating')).key,'rotating')
 assert.equal(markOf(t('overrated','riser','guarded')).key,'guarded')
 assert.equal(markOf(t('overrated','riser')).key,'riser')
 assert.equal(markOf(t('overrated')).key,'overrated')
 assert.equal(markOf(t('held')),null)
})
test('pool numbers always print one decimal',()=>{
 assert.equal(oneDecimal(21),'21.0');assert.equal(oneDecimal(21.54),'21.5');assert.equal(oneDecimal(null),'—')
})
test('after the lock Do it leads with tomorrow\'s step; before it, today\'s step stays',()=>{
 const today={effective_date:'2026-11-06',add:{id:1,name:'High Upside',team:1},drop:{id:11,name:'Our Mid',team:2},gain:9}
 const later={effective_date:'2026-11-07',add:{id:2,name:'Steady Guy',team:3},drop:{id:10,name:'Our Low',team:2},gain:7}
 const r=radar();r.add_plan.plan={...r.add_plan.plan,gain:16,steps:[twoStarts(today),twoStarts(later)]}
 const before=doStep(r,null,NOW)
 assert.equal(before.action,'swap');assert.equal(before.step.add.name,'High Upside')
 const locked=radar({roster_deadline:{date:'2026-11-06',deadline:'2026-11-07T00:00:00Z',state:'locked'}});locked.add_plan.plan={...r.add_plan.plan,steps:[twoStarts(later)]}
 const after=doStep(locked,null,Date.parse('2026-11-07T02:00:00Z'))
 assert.equal(after.action,'tomorrow');assert.equal(after.tomorrow,'2026-11-07');assert.equal(after.step.add.name,'Steady Guy')
 // Without a step for tomorrow, the locked view is unchanged: hold, naming the next step if any.
 const none=radar({roster_deadline:{date:'2026-11-06',deadline:'2026-11-07T00:00:00Z',state:'locked'}})
 assert.equal(doStep(none,null,Date.parse('2026-11-07T02:00:00Z')).action,'hold')
 // Tonight's next-day swap is made (2026-11-12, Oso Ighodaro): tomorrow's step stays quiet.
 const made={add:{id:5,name:'Cameron Johnson'},drop:{id:10,name:'Our Low'},effective_date:'2026-11-07'}
 assert.notEqual(doStep({...locked,pending_next_day:[made]},null,Date.parse('2026-11-07T02:00:00Z')).action,'tomorrow')
})
test('back-to-back second nights mark plan days, pool tags and the Games axis, never the value',()=>{
 const sim={back_to_back:{'2026-11-06':[],'2026-11-07':[3]},schedule:{'2026-11-06':[1,2,3],'2026-11-07':[1,2,3]}}
 const step={effective_date:'2026-11-06',add:{id:2,name:'Steady Guy',team:3},drop:{id:11,name:'Our Mid',team:2},gain:9}
 const r=radar();r.add_plan.plan={...r.add_plan.plan,gain:9,steps:[twoStarts(step)]}
 r.available=r.available.map(p=>p.id===2?{...p,team:3}:{...p,team:1})
 const v=permutations(r,sim,{eye,now:NOW}),plan=v.cards.find(c=>c.key==='plan')
 assert.deepEqual(plan.days.map(d=>d.b2b),[[],['Steady Guy']])
 const steady=poolView(r,{eye,simulation:sim}).rows.find(x=>x.player.id===2)
 assert.ok(steady.tags.some(t=>t.key==='b2b'&&/^B2B /.test(t.text)));assert.equal(steady.mark?.key==='b2b',false)
 assert.equal(steady.value,poolView(r,{eye}).rows.find(x=>x.player.id===2).value)
 const card={...r.available.find(p=>p.id===2),schedule_context:{matchup_remaining:{games:2},next_week:{games:3}}}
 assert.equal(playerAxes(card,{radar:r,simulation:sim}).find(a=>a.key==='games').text,'2 left + 3 next wk · 1 b2b')
 assert.equal(playerAxes(card,{radar:r}).find(a=>a.key==='games').text,'2 left + 3 next wk')
})
test('IR moves always show after the top three, priced next week when the matchup is unchanged',()=>{
 const r=radar({whatif:{ir_moves:[{kind:'activate',add:{id:5,name:'Keegan Murray',team:3},drop:{id:11,name:'Our Mid',team:2},matchup_delta:0,next_week:{delta:2.08},ros:{per_game:1.04},back:null},
  {kind:'stash',espn_only:true,add:{id:6,name:'Jalen Suggs',team:4},drop:{id:11,name:'Our Mid',team:2},matchup_delta:0,next_week:{delta:-0.1},ros:{per_game:4.8},back:'2026-11-10'}]}})
 const v=permutations(r,null,{eye,now:NOW}),act=v.cards.find(c=>c.key==='ir:activate:5:11'),stash=v.cards.find(c=>c.key==='ir:stash:6:11')
 assert.equal(act.label,'Activate Keegan Murray for Our Mid');assert.equal(act.unit,'nw');assert.equal(act.gain,2.08);assert.equal(act.adds,0);assert.equal(act.ros,1.04)
 assert.equal(stash,undefined,'negative gains stay off Ways')
})
