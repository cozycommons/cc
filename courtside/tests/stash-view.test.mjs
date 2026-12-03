import test from 'node:test'
import assert from 'node:assert/strict'
import {stashView} from '../frontend/stash-view.js'
const row=(id,name,H,C,edge,extra={})=>({id,name,where:'free agent',kind:'injury',H,C,edge,clears_cost:edge>0,
 p_back:{14:0.61,30:0.77,60:0.86},reported_return:'2026-11-19',reported_by:'ESPN (provisional)',market:'free agent',
 value_after:22.4,value_basis:'autopilot corrected',...extra})
test('the stash board draws H against C per lane and flags what clears our cost',()=>{
 const v=stashView({day:'2026-11-14',lanes:{stash_now:[row(1,'Tobias Harris',1120,1390,-270)],
  drop_watch:[row(2,'Joel Embiid',2228,1390,838,{where:'rostered',team_name:'Team 7',market:'possible drop'})]},
  watches:[{name:'Jalen Smith',team_name:'Team 11',status:'rostered'}]})
 assert.deepEqual(v.lanes.map(l=>[l.title,l.rows.length]),[['On the wire',1],['A rival may drop',1]])
 const [harris]=v.lanes[0].rows,[embiid]=v.lanes[1].rows
 assert.equal(harris.edge,'-270');assert.equal(harris.clears,false);assert.equal(embiid.edge,'+838')
 assert.equal(embiid.h,1);assert.ok(Math.abs(harris.c-1390/2228)<1e-9)
 assert.equal(harris.back,'61% back in 2 wk · 77% in 30d');assert.equal(harris.reported,'back Nov 19')
 assert.deepEqual(v.watches,['Jalen Smith (Team 11): rostered'])
 assert.deepEqual(v.leftWire,[])
 assert.deepEqual(stashView({lanes:{},left_wire:[{name:'Stephen Curry',team_name:'Team 7'}]}).leftWire,['Stephen Curry → Team 7'])
 assert.equal(stashView(null),null)
})
