import test from 'node:test'
import assert from 'node:assert/strict'
import {isSwipe,ownsGesture,scrolledSideways,sidewaysScrollers,swipeTarget} from '../frontend/swipe.js'
import {holdScrub,HOLD_MS} from '../frontend/ui/state.js'

test('only clearly sideways swipes count',()=>{
 assert.ok(isSwipe(-90,20));assert.ok(!isSwipe(-90,60));assert.ok(!isSwipe(40,0))
})

test('swipes move Home ⇄ League and back out of other views',()=>{
 assert.equal(swipeTarget({view:'Home'},-100),'#/plan');assert.equal(swipeTarget({view:'Home'},100),null)
 assert.equal(swipeTarget({view:'League'},100),'#/plan')
 assert.equal(swipeTarget({view:'Plan'},-100),'#/league');assert.equal(swipeTarget({view:'Plan'},100),'#/home');assert.equal(swipeTarget({view:'League'},-100),'#/pundits');assert.equal(swipeTarget({view:'Pundits'},100),'#/league')
 assert.equal(swipeTarget({view:'Settings'},100),'#/home')
 assert.equal(swipeTarget({view:'Matchup',week:3,key:'1-2'},100,null),'#/league')
})

test('matchup swipes follow League card order, then back out',()=>{
 const team=id=>({id,name:`T${id}`})
 const sim={team_ids:[1,2],league:[{home:team(1),away:team(2),ours:true,chance:40},{home:team(3),away:team(4),ours:false,chance:90},{home:team(5),away:team(6),ours:false,chance:55}]}
 assert.equal(swipeTarget({view:'Matchup',week:3,key:'1-2'},-100,sim),'#/matchup/3/5-6')
 assert.equal(swipeTarget({view:'Matchup',week:3,key:'5-6'},-100,sim),'#/matchup/3/3-4')
 assert.equal(swipeTarget({view:'Matchup',week:3,key:'3-4'},-100,sim),null)
 assert.equal(swipeTarget({view:'Matchup',week:3,key:'5-6'},100,sim),'#/matchup/3/1-2')
 assert.equal(swipeTarget({view:'Matchup',week:3,key:'1-2'},100,sim),'#/league')
})

// Minimal DOM stand-ins: a class list, a parent and sizes are all the gesture helpers read.
const node=(classes,{parent=null,wide=false,overflowX='visible',scrollLeft=0}={})=>({nodeType:1,parentElement:parent,classes,overflowX,scrollLeft,scrollWidth:wide?600:300,clientWidth:300,matches(sel){return sel.split(',').some(s=>s.startsWith('.')&&classes.includes(s.slice(1)))}})
globalThis.getComputedStyle=el=>({overflowX:el.overflowX})

test('the touch pager and sheets own their gestures; charts and tables do not',()=>{
 const pager=node(['cs-pager']),pane=node(['cs-pane'],{parent:pager}),chart=node(['cs-chart'],{parent:pane})
 assert.ok(ownsGesture(chart))
 const page=node(['cs-page']),table=node(['cs-table-wrap'],{parent:page,wide:true,overflowX:'auto'})
 assert.ok(!ownsGesture(node(['cs-chart'],{parent:page})));assert.ok(!ownsGesture(table))
 assert.ok(ownsGesture(node(['cs-row'],{parent:node(['cs-sheet'],{parent:page})})))
})

test('a sideways table keeps the swipe it scrolled and hands one off at its edge',()=>{
 const table=node(['cs-table-wrap'],{parent:node(['cs-page']),wide:true,overflowX:'auto'}),cell=node(['cell'],{parent:table})
 assert.equal(sidewaysScrollers(cell).length,1)
 const scrolling=sidewaysScrollers(cell);table.scrollLeft=120;assert.ok(scrolledSideways(scrolling))
 const atEdge=sidewaysScrollers(cell);assert.ok(!scrolledSideways(atEdge))
 assert.equal(sidewaysScrollers(node(['cell'],{parent:node(['cs-pane'],{overflowX:'hidden',wide:true})})).length,0)
})

test('touch scrubs the chart only after a still hold',()=>{
 let fire=null,cancelled=0;const scrubbed=[],clock={schedule:(f,ms)=>{assert.equal(ms,HOLD_MS);fire=f;return 1},cancel:()=>{cancelled++;fire=null}}
 const hold=holdScrub(x=>scrubbed.push(x),clock)
 hold.down(100,50);assert.equal(hold.move(130,52),false);assert.equal(fire,null);assert.ok(!hold.held)
 hold.down(100,50);assert.equal(hold.move(104,53),false);fire();assert.ok(hold.held);assert.deepEqual(scrubbed,[100])
 assert.equal(hold.move(60,70),true);assert.deepEqual(scrubbed,[100,60])
 hold.end();assert.ok(!hold.held);assert.equal(hold.move(40,70),false);assert.deepEqual(scrubbed,[100,60])
})
