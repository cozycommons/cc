import test from 'node:test'
import assert from 'node:assert/strict'
import {swapSkip} from '../frontend/swap-view.js'
import {doStep,permutations} from '../frontend/moves-view.js'
import {todayPlanComparison,stepLines,longTerm} from '../frontend/plan-page.js'
import {stepActionsView} from '../frontend/step-action.js'
import {twoStarts,corrected} from './fixtures/swap-evidence.mjs'

const date='2026-11-22',as_of='2026-11-22T08:03:25Z',now=Date.parse(as_of)
const hold={id:6606,name:'Damian Lillard'},wire={id:4702382,name:'Tristan da Silva'}
const swap={effective_date:date,add:wire,drop:hold,credited_games:[date],gain:19.94,skip:{reason:'Hold-list drop for 1 credited start'}}
const radar={date,as_of,our_team:3,espn:{team_id:3,league_id:9,season:2027},
 basis_values:corrected(wire.id,6606),add_plan:{as_of,basis:{holds:[6606],hold_bar:25.64},
 plan:{steps:[swap],gain:19.94}}}

test('last-day hold-list cut is a skipped plan row, and Home has no action or gain card for it',()=>{
 const result=doStep(radar,null,now)
 assert.equal(result.action,'hold')
 assert.equal(result.skipped.skip,'Hold-list drop for 1 credited start')
 assert.deepEqual(permutations(radar,null,{now}).cards.map(c=>c.key),['hold'])
 const action=stepActionsView(swap,radar,{now})
 assert.equal(action.status.label,'Skip')
 assert.equal(action.url,null);assert.equal(action.command,null)
 const good=stepActionsView(twoStarts({...swap,skip:null}),radar,{now})
 assert.match(good.url,/rosterfix/);assert.match(good.command,/courtside swap/)
})

test('Plan reads the API verdict for a step and a pickup',()=>{
 const skip={reason:'Recent drop below the hold bar'}
 const row=twoStarts({add_id:wire.id,drop_id:2,add:wire.name,drop:'Stream spot',date,gain:8,skip})
 assert.equal(stepLines({plan:{steps:[row]}})[0].skip,skip.reason)
 const bets={long_term:{hold_bar:25.64,bets:[{...wire,value:22,points:1000,skip}]}}
 assert.deepEqual(longTerm(bets).now,[])
 assert.equal(longTerm(bets).skippedPickups.length,1)
})

test('Plan identifies both same-capture repricing and different source timestamps',()=>{
 const gafford={date,add:'Daniel Gafford',add_id:4278049,drop:hold.name,drop_id:hold.id,
  skip:{reason:'Recent drop with no Autopilot value'}}
 const plan={as_of,this_week:{from:date,steps:[gafford]}}
 assert.match(swapSkip(gafford),/Recent drop/)
 assert.deepEqual(todayPlanComparison(plan,radar),{home:swap,homeAt:as_of,sameCapture:true})
 assert.equal(todayPlanComparison({...plan,as_of:'2026-11-22T08:13:00Z'},radar).sameCapture,false)
 assert.equal(todayPlanComparison({...plan,this_week:{from:date,steps:[{...gafford,add_id:wire.id}]}},radar),null)
})
