import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {seasonTeams,privateSeason} from '../frontend/season-view.js'

const data = JSON.parse(readFileSync(new URL('./fixtures/season.json', import.meta.url)))

test('teams are ordered by title odds with an expected place', () => {
  const teams = seasonTeams(data, 'balanced')
  assert.equal(teams.length, 12)
  assert.ok(teams.every((t, i) => i === 0 || t.title_pct <= teams[i - 1].title_pct))
  assert.ok(teams[0].expectedPlace >= 1 && teams[0].expectedPlace <= 12)
})

test('private selection follows the server forecast and preserves inputs',()=>{
 const forecast={version:'season-v2.1',label:'Season v2.1',fallback:false,range_label:'80% wins range',
  four_week:{matchups:[{week:3,opponent_id:2,win_pct:60}],expected_wins:.6},
  teams:[{id:1,title_pct:20,playoff_pct:90,expected_wins:18,wins_range_80:[16,20]},{id:2,title_pct:40,playoff_pct:95,expected_wins:19,wins_range_80:[17,21]}]}
 const live={...data,forecast}
 const before=JSON.stringify(live)
 const selected=privateSeason(live)
 assert.equal(selected.version,'Season v2.1')
 assert.equal(selected.promoted,true)
 assert.deepEqual(selected.teams.map(t=>t.id),[2,1])
 assert.equal(selected.fourWeek.expected_wins,.6)
 assert.equal(JSON.stringify(live),before)
 const fallback={version:'season-v1',label:'Season v1',fallback:true,reason:'Rolled back by the owner to season-v1.'}
 for(const f of [fallback,undefined,{...forecast,teams:[]}]){
  const chosen=privateSeason({...data,forecast:f},'hot')
  assert.equal(chosen.promoted,false)
  assert.equal(chosen.version,'Season v1')
  assert.deepEqual(chosen.teams,seasonTeams(data,'hot'))
 }
 assert.equal(privateSeason({...data,forecast:fallback}).reason,fallback.reason)
 assert.equal(privateSeason(null).promoted,false)
})
import {seasonShadows,seasonTrack} from '../frontend/season-view.js'
test('v3 shadows line up with season-v2.1 teams and stay absent without arms',()=>{
 const forecast={teams:[{id:1,name:'A',playoff_pct:60},{id:2,name:'B',playoff_pct:40}],shadows:[{arm:'v3_offset_bands',teams:[{id:2,playoff_pct:38},{id:1,playoff_pct:62}]},{arm:'v3_minutes',teams:[{id:1,playoff_pct:64}]}]}
 const view=seasonShadows(forecast)
 assert.deepEqual(view.arms.map(a=>a.name),['Offset bands','Recent minutes']);assert.ok(view.arms[1].help)
 assert.deepEqual(view.rows.map(r=>[r.name,r.base,...r.arms]),[['A',60,62,64],['B',40,38,null]])
 assert.equal(seasonShadows({teams:forecast.teams,shadows:[]}),null);assert.equal(seasonShadows(undefined),null)
})
test('season track record prefers the pooled view and labels it descriptive',()=>{
 const h=n=>({'4w':{n_finished_matchups:n,models:{v2_scaled:{win_brier:.2},v1:{win_brier:.21}}}})
 assert.equal(seasonTrack({target_matchups:60,horizons:h(0)}),'Season v2.1: 0 of 60 four-week matchups scored; Brier v2.1 0.200, v1 0.210.')
 assert.match(seasonTrack({target_matchups:60,horizons:h(0),pooled:{versions:2,horizons:h(66)}}),/66 of 60 .*pooled across 2 code versions, descriptive/)
 assert.equal(seasonTrack(undefined),null)
})
