import test from 'node:test'
import assert from 'node:assert/strict'
import {seenSnapshot,sinceParts,readSeen,writeSeen,SEEN_KEY} from '../frontend/since-view.js'
const sim=(ours,chance,matchup_id=3)=>({matchup_id,scores:[ours,500],days:[{chance:10},{chance}]})
const today=(...players)=>({players:players.map(([id,name,injury])=>({id,name,injury}))})
test('a half-loaded page is never the baseline',()=>{
 assert.equal(seenSnapshot({simulation:sim(1,2),today:null}),null)
 assert.equal(seenSnapshot({simulation:{days:[]},today:today()}),null)
})
test('points, odds, health and autopilot swaps read as one line',()=>{
 const prev=seenSnapshot({simulation:sim(493,42.4),today:today([1,'Dejounte Murray','ACTIVE'],[2,'Keegan Murray','ACTIVE'],[3,'Zion Williamson','OUT'],[4,'Jalen Johnson','ACTIVE'])},1000)
 const runs=[{status:'swapped',recorded_at:'2026-11-04T15:00:00Z',step:{add:{id:5,name:'Myles Turner'},drop:{id:4,name:'Jalen Johnson'}}},{status:'shadow_swap',recorded_at:'2026-11-04T16:00:00Z',step:{add:{id:6,name:'Not Real'}}}]
 const cur=seenSnapshot({simulation:sim(531,51.2),today:today([1,'Dejounte Murray','OUT'],[2,'Keegan Murray','DAY_TO_DAY'],[3,'Zion Williamson','ACTIVE'],[5,'Myles Turner','ACTIVE']),runs},Date.parse('2026-11-04T18:00:00Z'))
 assert.deepEqual(sinceParts(prev,cur,runs),['+38 pts','odds 42→51%','D. Murray ruled out','K. Murray day-to-day','Williamson cleared','autopilot swapped Turner in'])
 assert.deepEqual(sinceParts(cur,cur,runs),[])  // Nothing changed: the line hides.
 assert.deepEqual(sinceParts(null,cur,runs),[])  // First visit: the line hides.
})
test('a new matchup drops points and odds but keeps roster news; a manual add says added',()=>{
 const prev=seenSnapshot({simulation:sim(900,80,2),today:today([1,'Ann Able','ACTIVE'])},0)
 const cur=seenSnapshot({simulation:sim(12,55,3),today:today([1,'Ann Able','OUT'],[2,'Bo Bare','ACTIVE'])},10)
 assert.deepEqual(sinceParts(prev,cur,[]),['Able ruled out','Bare added'])
})
test('storage failures never break Home',()=>{
 const broken={getItem(){throw Error('denied')},setItem(){throw Error('full')}}
 assert.equal(readSeen(broken),null);assert.doesNotThrow(()=>writeSeen({at:1},broken))
 const memory=new Map(),store={getItem:k=>memory.get(k)??null,setItem:(k,v)=>memory.set(k,v)}
 writeSeen({at:1,ours:3},store);assert.deepEqual(readSeen(store),{at:1,ours:3});assert.ok(memory.has(SEEN_KEY))
 memory.set(SEEN_KEY,'{bad');assert.equal(readSeen(store),null)
})
