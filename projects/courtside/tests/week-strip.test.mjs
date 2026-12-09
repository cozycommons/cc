import {corrected,twoStarts} from './fixtures/swap-evidence.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {weekView} from '../frontend/week-grid.js'
const credited=(id,state,min,expected,actual=null)=>({id,name:`P ${id}`,expected,actual,game:{state},box:{min}})
const sim={matchup_start:'2026-11-02',through:'2026-11-04',date:'2026-11-03',
 schedule:{'2026-11-02':[1,2],'2026-11-03':[1,2,3],'2026-11-04':[1]},back_to_back:{'2026-11-03':[1,3]},
 performance:[
  {date:'2026-11-02',state:'final',actual:[80,90],counting_expected:[100,95],players:[[credited(10,'post',30,40,50),credited(20,'post',0,30,0)],[]],lineup:[{left_out:[]}]},
  {date:'2026-11-03',state:'projected',actual:[0,0],baseline:[60,70],players:[[credited(10,'pre',null,40),credited(20,'pre',null,30)],[]],lineup:[{left_out:[{id:30,name:'P 30',reason:'bench'}]}]},
  {date:'2026-11-04',state:'projected',actual:[null,null],players:[[credited(10,'pre',null,40)],[]]}],
 days:[{date:'2026-11-03',expected:[65,72]},{date:'2026-11-04',expected:[40,55]}]}
const players=[{id:30,name:'P 30',team:3,v2:20},{id:10,name:'P 10',team:1,v2:30},{id:20,name:'P 20',team:2,v2:35},{id:40,name:'P 40',team:1,v2:50,health:'OUT'}]
const radar={basis_values:corrected(99),date:'2026-11-03',fresh_until:'2999-01-01T00:00:00Z',add_plan:{plan:{steps:[
 twoStarts({effective_date:'2026-11-03',add:{id:99,name:'Add One',team:3},drop:{id:20,name:'P 20',team:2},gain:12.5}),
 {effective_date:'2026-11-02',add:{id:98,name:'Old',team:1},drop:{id:10},gain:3}],days:[]}}}
const view=()=>weekView(sim,players,{today:'2026-11-03',slots:3,radar})
test('week strip counts open starts per day against the starting slots',()=>{
 const w=view()
 assert.deepEqual(w.days.map(d=>d.starts),[1,2,1],'a past credited start without minutes did not count')
 assert.deepEqual(w.days.map(d=>d.open),[2,1,2])
 assert.equal(w.days[0].past,true);assert.equal(w.days[1].today,true)
 assert.equal(weekView(sim,players,{today:'2026-11-03',radar}).days[1].open,null,'no slot count, no open count')
})
test('week strip shows each side: actuals once final, expected ahead',()=>{
 const [final,today,next]=view().days.map(d=>d.points)
 assert.deepEqual([final.ours,final.theirs,final.scored],[80,90,[true,true]])
 assert.deepEqual(final.expected,[100,95])
 assert.deepEqual([today.ours,today.theirs,today.scored],[65,72,[false,false]],'the forecast day wins over the saved baseline')
 assert.deepEqual([next.ours,next.theirs],[40,55])
 assert.equal(view().high,100)
})
test('week strip lands planned adds on their day, marks a second night, and drops past steps',()=>{
 const w=view()
 assert.deepEqual(w.days.map(d=>d.plan.length),[0,1,0])
 const s=w.days[1].plan[0]
 assert.equal(s.add.name,'Add One');assert.equal(s.b2b,true);assert.equal(s.gain,12.5)
 assert.equal(s.key,'2026-11-03:99:20','the key Moves uses for the same step')
 assert.deepEqual(w.days[1].leftOut.map(p=>p.id),[30])
 assert.deepEqual(w.days[1].starters.map(p=>[p.id,p.expected]),[[10,40],[20,30]])
})
test('week strip sorts players by games left, then value, and mutes OUT players',()=>{
 const w=view()
 assert.deepEqual(w.rows.map(r=>[r.player.id,r.left]),[[40,2],[10,2],[20,1],[30,1]])
 assert.deepEqual(w.rows.map(r=>r.muted),[true,false,false,false])
 assert.equal(weekView({...sim,schedule:undefined},players),null)
})
