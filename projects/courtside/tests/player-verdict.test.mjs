import {corrected,withPath} from './fixtures/swap-evidence.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {playerVerdict,rowId,CORE_MARGIN,DROP_CAVEAT} from '../frontend/player-verdict.js'
import {streamRows} from '../frontend/home-view.js'
import {tradeMoveRows} from '../frontend/trades-view.js'
const NOW=Date.parse('2026-11-04T18:00:00Z')
const game=(state='pre')=>({state,start:'2026-11-05T01:00Z',opponent:'UTAH'})
const mine=(id,name,extra={})=>({id,name,slot:'PG',starter:true,injury:'ACTIVE',game:game(),projection:30,target:'PG',...extra})
const fa=(id,name,extra={})=>({id,name,team:1,status:'FREEAGENT',on_team:0,injury:'ACTIVE',health_context:{status:'ACTIVE'},projection:20,...extra})
// One roster, one pool, one Moves list: a stream swap (add Fay for Dee), a trade board and autopilot's hold list.
function feeds({candidates,recs=[],step=null}={}){
 const today={date:'2026-11-04',complete:false,recommendations:recs,players:[
  mine(1,'Ann Core'),mine(2,'Bob Hold',{slot:'SG',target:'SG'}),mine(3,'Cal Chip',{slot:'SF',target:'SF'}),mine(4,'Dee Drop',{slot:'BENCH',starter:false,target:'BENCH',game:game('post')}),
  mine(5,'Eve Hurt',{slot:'IR',starter:false,injury:'OUT',target:'IR',game:null}),mine(6,'Gus Bench',{slot:'BENCH',starter:false,target:'BENCH'}),mine(7,'Hal Low',{slot:'BENCH',starter:false,target:'BENCH',game:null}),mine(8,'Ivy Pundit',{slot:'C',target:'C'})]}
 const radar={date:'2026-11-04',as_of:'2026-11-04T17:55:00Z',fresh_until:'2026-11-04T19:00:00Z',rules:{remaining_matchup:4},roster_deadline:{deadline:'2026-11-05T00:00:00Z',state:'open'},
  teams:[{id:20,name:'Rivals'}],roster_review:today.players.map(p=>({id:p.id,name:p.name,team:2,injury:p.injury,health_context:{status:p.injury}})),
  available:[fa(101,'Fay Stream'),fa(102,'Gil Pass'),fa(103,'Hap Wait',{status:'WAIVERS'})],model:{availability:{ACTIVE:0.95,OUT_next_game:0},shrink:{factor:0.9}},
  pickup_assessment:{version:'schedule-swap-v2',matchup_through:'2026-11-08',remaining_acquisitions:4,label:'shadow',depth_basis:'depth',
   candidates:candidates??[{adds:[fa(101,'Fay Stream')],drops:[{id:4,name:'Dee Drop'}],matchup_gain:21.5,after_matchup_gain:3,acquisitions:1,assessment:{chance_delta_pp:2.4}}]}}
 radar.basis_values=corrected(101,102,103)
 radar.pickup_assessment.candidates=radar.pickup_assessment.candidates.map(withPath)
 const trades={horizon:{start:'2026-11-05',end:'2026-12-02'},send_out_trades:[
  {partner_team_id:20,partner_team_name:'Rivals',give:[{id:3,name:'Cal Chip'}],get:[{id:201,name:'Ray Target'}],our_private_gain:12.6,partner_public_gain:2,partner_perceived_gain:2},
  {partner_team_id:21,partner_team_name:'Others',give:[{id:2,name:'Bob Hold'}],get:[{id:202,name:'Sam Else'}],our_private_gain:4.1,partner_public_gain:1,partner_perceived_gain:1}]}
 const autopilot={runs:step?[{date:'2026-11-04',status:'shadow_swap',recorded_at:'2026-11-04T17:00:00Z',step,gain:{step:18.2}}]:[],hold_bar:{bar:20,bar_without_pundit:19.5,replacement:{players:[{id:102,name:'Gil Pass',value:18.4}]},players:[
  {id:1,value:30,hold:true,basis:'active'},{id:2,value:22,hold:true,basis:'active'},{id:3,value:26,hold:true,basis:'active'},{id:4,value:15,hold:false,basis:'active'},
  {id:5,value:28,hold:true,basis:'return',injury:'OUT'},{id:6,value:21,hold:true,basis:'active'},{id:7,value:17,hold:false,basis:'active'},{id:8,value:19,hold:true,pundit:true,basis:'active'}]}}
 const simulation={injury_returns:{5:{first_back:'2026-11-12'}}}
 return {today,radar,trades,autopilot,simulation,eye:{},now:NOW}
}
const verdict=(id,f=feeds())=>playerVerdict({id},f)
test('a This matchup stream row sets Drop candidate and Stream add, linked to that row',()=>{
 const drop=verdict(4),add=verdict(101)
 assert.equal(drop.verdict,'Drop candidate');assert.equal(drop.source,'stream');assert.equal(drop.caveat,DROP_CAVEAT)
 assert.match(drop.why[0],/^This matchup: drop for Stream, \+21\.5 pts \(schedule-swap-v2\) through /)
 assert.equal(drop.why[1],'Win chance +2.4 pp (matchup v2)')
 assert.equal(add.verdict,'Stream add');assert.equal(add.caveat,DROP_CAVEAT);assert.equal(add.link.target,rowId.stream([{id:101}],[{id:4}]))
})
test('the win-chance line names the forecast that computed it; an unversioned save was matchup v2',()=>{
 const candidates=[{adds:[fa(101,'Fay Stream')],drops:[{id:4,name:'Dee Drop'}],matchup_gain:21.5,after_matchup_gain:3,acquisitions:1,assessment:{chance_delta_pp:2.4,forecast_version:'matchup-v2.2'}}]
 assert.equal(verdict(4,feeds({candidates})).why[1],'Win chance +2.4 pp (matchup v2.2)')
})
test('only Moves’ first trade row makes a Trade chip; a later row is context under the hold',()=>{
 const chip=verdict(3),held=verdict(2),target=verdict(201)
 assert.equal(chip.verdict,'Trade chip');assert.match(chip.why[0],/^Give Chip for Target, \+12\.6 pts\/wk \(Courtside\) · Rivals$/)
 assert.equal(chip.link.target,rowId.trade({partner_team_id:20,give:[{id:3}],get:[{id:201}]}));assert.match(chip.caveat,/not an order/)
 assert.equal(held.verdict,'Hold');assert.ok(held.why.some(w=>w.startsWith('Give Hold for Else, +4.1')))
 assert.equal(target.verdict,'Trade target');assert.match(target.why[0],/^Get Target for Chip/)
})
test('injury beats the hold list and shows the forecast return date',()=>{
 const v=verdict(5)
 assert.equal(v.verdict,'Injured · back Nov 12');assert.equal(v.why[0],'Return date provisional (ESPN injury feed)')
 assert.match(v.why[1],/^Return value 28\/game vs 20 hold bar$/);assert.equal(v.caveat,null)
})
test('the lineup engine sets Start and Sit today only while its change can be applied',()=>{
 const recs=[{name:'Gus Bench',from:'BENCH',to:'SG',actionable:true},{name:'Bob Hold',from:'SG',to:'BENCH',actionable:true}]
 const start=verdict(6,feeds({recs})),sit=verdict(2,feeds({recs}))
 assert.equal(start.verdict,'Start today');assert.equal(start.why[0],'Lineup engine: start at SG over Hold, 30 pts projected today');assert.equal(start.link.target,rowId.lineup)
 assert.equal(sit.verdict,'Sit today');assert.match(sit.why[0],/^Lineup engine: sit for Bench/)
 const locked=recs.map(r=>({...r,actionable:false}))
 assert.notEqual(verdict(6,feeds({recs:locked})).verdict,'Start today')
 // No change, a game still ahead and the engine keeps him on the bench.
 assert.equal(verdict(6).verdict,'Sit today')
})
test('the hold list sets Core hold, Hold and Drop candidate; a pundit hold stays a hold',()=>{
 assert.equal(verdict(1).verdict,'Core hold');assert.ok(30>=20*CORE_MARGIN)
 assert.equal(verdict(7).verdict,'Drop candidate');assert.equal(verdict(7).caveat,DROP_CAVEAT);assert.equal(verdict(7).why[0],'17/game, under the 20 hold bar')
 const pundit=verdict(8);assert.equal(pundit.verdict,'Hold');assert.match(pundit.why[0],/^Pundit hold; 19\/game is under the 20 bar$/)
})
test('free agents read Stream add, No projection add, Watch, or No move once adds close',()=>{
 assert.equal(verdict(102).verdict,'No projection add');assert.match(verdict(102).why[1],/^Top free agent, but 18\.4\/game is under the 20 hold bar$/)
 assert.equal(verdict(103).verdict,'Watch')
 const closed=feeds();closed.radar.roster_deadline={deadline:'2026-11-04T17:00:00Z',state:'locked'}
 const v=verdict(102,closed);assert.equal(v.verdict,'No move');assert.equal(v.why[0],'Adds closed: daily add deadline passed')
 const step=feeds({step:{add:{id:102,name:'Gil Pass'},drop:{id:7,name:'Hal Low'}}});step.radar.roster_deadline=closed.radar.roster_deadline
 const w=verdict(102,step);assert.equal(w.verdict,'Watch');assert.match(w.why[0],/^Autopilot shadow: add for Low, \+18\.2 pts \(add-path-v1\), not submitted$/)
})
test('eye-test lines fill spare room and never change the verdict',()=>{
 const plain=feeds(),eyed=feeds();eyed.eye={players:{1:{minutes_trend:{minutes:36,espn_minutes:31}},4:{minutes_trend:{minutes:10,espn_minutes:30}}}}
 for(const id of [1,4]){const a=verdict(id,plain),b=verdict(id,eyed);assert.equal(b.verdict,a.verdict);assert.equal(b.source,a.source)}
 assert.match(verdict(1,eyed).why.at(-1),/^Minutes up: 31 ESPN → 36 trend \(eye test\)$/)
 assert.ok(verdict(4,eyed).why.length<=3)
})
test('a missing feed is unknown, not a hold',()=>{
 const f=feeds();f.trades=null;f.autopilot=null
 const v=verdict(3,f);assert.equal(v.verdict,'No move');assert.deepEqual(v.unknown,['trades','hold list'])
})
// Every player a Moves row names gets that row's verdict, and no roster verdict contradicts the hold list.
test('no verdict contradicts its Moves row or the hold list',()=>{
 const cases=[feeds(),feeds({recs:[{name:'Gus Bench',from:'BENCH',to:'SG',actionable:true}]}),
  feeds({candidates:[{adds:[fa(102,'Gil Pass')],drops:[{id:3,name:'Cal Chip'}],matchup_gain:5,after_matchup_gain:0,acquisitions:1,assessment:{}},{adds:[fa(101,'Fay Stream')],drops:[{id:7,name:'Hal Low'}],matchup_gain:2,after_matchup_gain:0,acquisitions:1,assessment:{}}]})]
 for(const f of cases){
  const held=new Set(f.autopilot.hold_bar.players.filter(h=>h.hold).map(h=>h.id))
  for(const c of streamRows(f.radar,NOW).rows){for(const p of c.adds)assert.equal(verdict(p.id,f).verdict,'Stream add');for(const p of c.drops)if(!held.has(p.id))assert.equal(verdict(p.id,f).verdict,'Drop candidate')}
  const streamed=new Set(streamRows(f.radar,NOW).rows.flatMap(c=>[...c.adds,...c.drops].map(p=>p.id)))
  const top=tradeMoveRows(f.trades,NOW).rows[0]?.trade
  for(const p of top.give)if(!streamed.has(p.id))assert.equal(verdict(p.id,f).verdict,'Trade chip')
  for(const h of f.autopilot.hold_bar.players){const v=verdict(h.id,f)
   // A held player is never a drop, even when the pickup planner (which ignores holds) would drop him.
   if(h.hold)assert.notEqual(v.verdict,'Drop candidate',`held ${h.id}`)
   if(h.hold&&streamed.has(h.id))assert.ok(v.why.some(w=>/planner ignores holds/.test(w)))
   if(!h.hold)assert.ok(!['Core hold','Hold'].includes(v.verdict),`droppable ${h.id}`)
   if(['Drop candidate','Trade chip'].includes(v.verdict))assert.match(v.caveat,/not an order/)}
 }
})
test('a failed, stale or out-of-date feed leaves its decision unknown instead of restating hidden rows',()=>{
 const err=feeds();err.errors={radar:'HTTP 502',trades:'HTTP 502'}
 assert.notEqual(verdict(101,err).verdict,'Stream add');assert.notEqual(verdict(3,err).verdict,'Trade chip')
 assert.ok(verdict(3,err).unknown.includes('trades'));assert.ok(verdict(101,err).unknown.includes('stream swaps'))
 const stale=feeds();stale.radar.stale=true
 const v=verdict(102,stale);assert.equal(v.verdict,'No move');assert.equal(v.why[0],'Stream swaps unavailable');assert.ok(v.unknown.includes('stream swaps'))
 const recs=[{name:'Gus Bench',from:'BENCH',to:'SG',actionable:true}]
 for(const change of [{stale:true},{error:'ESPN 500'},{date:'2026-11-03'}]){const f=feeds({recs});Object.assign(f.today,change);assert.notEqual(verdict(6,f).verdict,'Start today',JSON.stringify(change))}
 const todayErr=feeds({recs});todayErr.errors={today:'HTTP 502'};assert.notEqual(verdict(6,todayErr).verdict,'Start today')
})
test('today\u2019s roster owns membership over an old hold-list entry',()=>{
 const f=feeds();f.today.players=f.today.players.filter(p=>p.id!==7);f.radar.roster_review=f.radar.roster_review.filter(p=>p.id!==7);f.radar.available.push(fa(7,'Hal Low'))
 assert.ok(!['Drop candidate','Hold','Core hold'].includes(verdict(7,f).verdict))
})
test('a gated trade or declined offer is context, never a Trade chip or target',()=>{
 const gated=feeds();gated.trades.send_out_trades[0].blocked_reason='Odds check failed'
 const chip=verdict(3,gated);assert.notEqual(chip.verdict,'Trade chip');assert.ok(chip.why.some(w=>/· Blocked/.test(w)))
 assert.equal(verdict(201,gated).verdict,'No move')
 const offer=feeds();offer.trades={horizon:{},incoming_offers:[{id:9,partner_team_id:20,give:[{id:3,name:'Cal Chip'}],get:[{id:201,name:'Ray Target'}],private_gain:-5,verdict:'decline'}]}
 const v=verdict(3,offer);assert.notEqual(v.verdict,'Trade chip');assert.ok(v.why.some(w=>w.startsWith('Pending offer: Give Chip for Target, -5.0 pts/wk (Courtside) · Decline')))
})
