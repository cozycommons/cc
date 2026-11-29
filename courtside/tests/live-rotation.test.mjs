import test from 'node:test'
import assert from 'node:assert/strict'
import {rotationView} from '../frontend/live-rotation-view.js'

test('rotation display distinguishes missing coverage from a true zero chance',()=>{
 assert.equal(rotationView({}),null)
 assert.equal(rotationView({live_rotation:{status:'not_live'}}),null)
 assert.equal(rotationView({live_rotation:{status:'unavailable',chance:null}}).unavailable,true)
 assert.equal(rotationView({live_rotation:{status:'ok',chance:0}}).chance,'0%')
 const view=rotationView({live_rotation:{status:'partial',chance:56,baseline_chance:68,changes:[{before:8,after:1.2}]}})
 assert.equal(view.partial,true)
 assert.equal(view.baseline,'68%')
 assert.equal(view.rows[0].scale,8)
})

test('bench context separates empirical re-entry from the if-done matchup scenario',()=>{
 const view=rotationView({live_rotation:{status:'ok',chance:30,coverage:[{id:1,on_court:false,fouls:5,
  return_evidence:{status:'unproven',n:45,returns:16,return_probability_at_bench:.40571},if_done_chance:22}]}})
 assert.equal(view.bench[0].returnPct,41)
 assert.match(view.bench[0].sample,/16\/45/)
 assert.equal(view.bench[0].if_done_chance,22)
 assert.equal(view.chance,'30%')
 const unknown=rotationView({live_rotation:{status:'ok',chance:30,coverage:[{id:1,on_court:false,fouls:0}]}})
 assert.equal(unknown.bench[0].returnPct,null)
})


test('time-aware return estimates and live context remain distinct from at-benching evidence',()=>{
 const view=rotationView({live_rotation:{status:'ok',chance:50,desk:{price:{probability:50}},observations:{g:{teams:[{name:'A'},{name:'B'}]}},
  coverage:[{id:1,side:0,name:'Player',covered:true,on_court:false,fouls:5,before:8,after:8,
   return_now:{status:'unproven',return_probability:.22,landmark_seconds:120},
   return_evidence:{return_probability_at_bench:.41,n:45,returns:16}}]}})
 assert.equal(view.bench[0].nowPct,22)
 assert.equal(view.bench[0].returnPct,41)
 assert.equal(view.players.length,1)
 assert.equal(view.games.length,1)
})

test('a live game card carries logos, the leader, game progress, our players and the Gamecast link',async()=>{
 const {gameCard,gameClock}=await import('../frontend/live-rotation-view.js')
 const g={game_id:'401909326',state:'in',period:4,seconds_left:362,clock:'6:02',
  teams:[{id:'18',name:'NY',score:92},{id:'14',name:'MIA',score:93}],players:{4066261:{},3032977:{}}}
 const card=gameCard(g,[{id:4066261,name:'Bam Adebayo',side:0},{id:3032977,name:'Giannis Antetokounmpo',side:1},{id:9,name:'Elsewhere',side:0}])
 assert.equal(card.teams[0].logo,'https://a.espncdn.com/i/teamlogos/nba/500/ny.png')
 assert.deepEqual(card.teams.map(t=>t.leading),[false,true])
 assert.equal(card.progress,Math.round((3*720+358)/2880*100))
 assert.deepEqual(card.ours.map(p=>p.name),['Bam Adebayo']);assert.deepEqual(card.theirs.map(p=>p.name),['Giannis Antetokounmpo'])
 assert.equal(card.link,'https://www.espn.com/nba/game/_/gameId/401909326');assert.equal(card.status,'Q4 6:02')
 assert.equal(gameClock({state:'in',period:2,clock:'20.8'}),'Q2 0:20.8');assert.equal(gameClock({state:'post',period:4}),'Final')
 assert.equal(gameClock({state:'in',period:3,clock:'0.0',seconds_left:0}),'End Q3');assert.equal(gameClock({state:'in',period:2,clock:'0:00'}),'Half')
})
