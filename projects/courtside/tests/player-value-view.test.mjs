import test from 'node:test'
import assert from 'node:assert/strict'
import {valueLine,edgeLines,shadowLine} from '../frontend/player-value-view.js'
import {eyeLines} from '../frontend/roster-view.js'
// Synthetic fixtures only; no fitted values.
const players={1:{player_value:{rating:30,ros:300,ros_games:12}},2:{player_value:{rating:20,ros:200,ros_games:12}},3:{player_value:{rating:10}}}
test('ROS reads as team games before lineup fit, never credited starts',()=>{
 assert.match(valueLine(players[1]),/30\.0 FPTS\/game if playing · ROS 300\.0 over 12 team games, before lineup fit/)
 assert.equal(valueLine({player_value:null}),null)
 assert.match(valueLine(players[3]),/ROS unavailable/)
 assert.ok(eyeLines(players[1]).some(l=>l.startsWith('Player value v1')))
})
test('replay advantage never claims an edge without minutes-trend overlap',()=>{
 const card={status:'insufficient_coverage',edge_claimed:false,next_look:'2026-11-25',coverage_bar:{played:300,calendar_days:21,shared_trend:150},
  prospective:{rows:0,days:0,vs_matchup_v2:{mean:null,n:0},vs_trend:{mean:null,n:0}},
  replay:{vs_matchup_v2:{mean:-1,low:-2,high:-.5,n:50},vs_espn:{mean:-1,n:50},vs_trend:{n:0}}}
 const {claim,lines}=edgeLines(card)
 assert.match(claim,/^No edge claimed · insufficient coverage · next look 2026-11-25/)
 assert.ok(lines.some(l=>/Minutes trend · 0 of 150 shared rows · required before any edge/.test(l)))
 assert.ok(lines.some(l=>l.startsWith('Replay, no credit · vs reconstructed v2 -1.0 [-2.0, -0.5]')))
 assert.match(edgeLines({...card,edge_claimed:true,status:'ready'}).claim,/registered look/)
 assert.match(edgeLines(null).claim,/Scorecard unavailable/)
 assert.ok(edgeLines({...card,as_of:'2026-11-04T00:00:00Z'}).lines.includes('Report as of 2026-11-04T00:00:00Z'))
})
test('a move shows its shadow difference only when every player is rated',()=>{
 assert.equal(shadowLine([{id:1}],[{id:3}],players),'Player value v1 shadow +20.0 FPTS/game if playing · not in rankings')
 assert.match(shadowLine([{id:3}],[{id:1},{id:2}],players),/shadow -40\.0/)
 assert.equal(shadowLine([{id:2}],[{id:9}],players),null)
 assert.equal(shadowLine([],[],players),null)
})
