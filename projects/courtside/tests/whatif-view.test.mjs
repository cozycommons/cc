import test from 'node:test'
import assert from 'node:assert/strict'
import {needFor,swapFor,whatifBars} from '../frontend/whatif-view.js'

const need={marks:[{date:'2026-11-07',slot:'C'}],days:[{date:'2026-11-06',state:'none'},{date:'2026-11-07',state:'only',slots:['C']},{date:'2026-11-08',state:'none'}]}
const swap={matchup_delta:4.8,ros:{per_game:-8.9,espn_per_game:-3.6,hold_bar:19.2},drop:{flags:['added today']},
  days:[{date:'2026-11-06',swapped:false,before:{points:190.6,starts:7},after:{points:190.6,starts:7},delta:0,emptied:[],filled:[],reasons:['before the swap']},
        {date:'2026-11-07',swapped:true,before:{points:188,starts:7},after:{points:201.7,starts:8},delta:13.7,emptied:[],filled:[],reasons:['Brown fills an open start (PG)']}]}
const radar={whatif:{effective:'2026-11-06',need:{6589:need},swaps:{'1:2:2026-11-07':swap,'1:2:2026-11-06':{...swap,matchup_delta:0}}}}

test('the need mark names the slot and day only he can fill; others get none',()=>{
  const v=needFor(radar,{id:6589})
  assert.match(v.text,/^Only C Sat/)
  assert.deepEqual(v.days.map(d=>d.state),['none','only','none'])
  assert.equal(needFor(radar,{id:1}),null)
  assert.equal(needFor({},{id:6589}),null)
})

test('a swap is found by its exact add, drop and effective date; pickup rows use today\'s',()=>{
  assert.equal(swapFor(radar,{id:1},{id:2},'2026-11-07').matchup_delta,4.8)
  assert.equal(swapFor(radar,{id:1},{id:2}).matchup_delta,0)
  assert.equal(swapFor(radar,{id:1},{id:3}),null)
})

test('bars share one scale per swap and keep ESPN as a comparison',()=>{
  const v=whatifBars(swap)
  assert.equal(v.rows[1].after,100)
  assert.ok(v.rows[1].before<100)
  assert.equal(v.rows[1].starts,'7→8')
  assert.equal(v.espn,-3.6)
  assert.equal(whatifBars(null),null)
})
