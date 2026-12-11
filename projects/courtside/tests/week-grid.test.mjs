import test from 'node:test'
import assert from 'node:assert/strict'
import {weekGrid,gameDays} from '../frontend/week-grid.js'
const credited=(id,state,min)=>({id,game:{state},box:{min}})
const sim={matchup_start:'2026-11-02',through:'2026-11-05',date:'2026-11-04',
 schedule:{'2026-11-02':[1,2],'2026-11-03':[],'2026-11-04':[1,2,3]},
 performance:[{date:'2026-11-02',players:[[credited(10,'post',30)],[]]},{date:'2026-11-03',players:[[],[]]},
  {date:'2026-11-04',players:[[credited(10,'post',null),credited(20,'pre',null)],[]]},{date:'2026-11-05',players:[[credited(20,'pre',null)],[]]}]}
const players=[{id:10,team:1,game:{state:'post'}},{id:20,team:2,game:{state:'pre'}},{id:30,team:3,game:{state:'in'}},{id:40}]
test('week grid marks counted, sat, projected starts and bench by day',()=>{
 const g=weekGrid(sim,players,{today:'2026-11-04',slots:10})
 assert.deepEqual(g.dates.map(d=>d.date),['2026-11-02','2026-11-03','2026-11-04','2026-11-05'])
 assert.deepEqual(g.rows[0].cells,['counted',null,'sat','unknown'],'a credited start whose game passed without minutes did not count')
 assert.deepEqual(g.rows[1].cells,['sat',null,'start','unknown'],'a past game off the credited list sat')
 assert.deepEqual(g.rows[2].cells,[null,null,'sat','unknown'],'a live game off the credited list is sitting')
 assert.deepEqual(g.rows[3].cells,['unknown','unknown','unknown','unknown'],'no team id means unknown, never an off day')
 assert.deepEqual(g.dates.map(d=>d.starts),[1,0,1,1]);assert.equal(g.dates[1].off,true);assert.equal(g.dates[2].today,true);assert.equal(g.slots,10)
})
test('week grid and game days need the schedule field',()=>{
 assert.equal(weekGrid({...sim,schedule:undefined},players),null)
 assert.deepEqual(gameDays(sim,2,'2026-11-04'),[{date:'2026-11-04',today:true,game:true}])
 assert.equal(gameDays(sim,undefined),null)
})
test('a player dropped mid-matchup keeps a row for the days he counted',()=>{
 const g=weekGrid(sim,players.filter(p=>p.id!==10),{today:'2026-11-04'})
 const row=g.rows.at(-1)
 assert.deepEqual(row.player,{id:10,name:undefined,departed:true})
 assert.deepEqual(row.cells,['counted',null,'sat',null],'only credited days show; nothing after today')
 assert.equal(weekGrid(sim,players,{today:'2026-11-04'}).rows.length,players.length,'no extra rows while everyone is rostered')
})
