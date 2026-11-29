import test from 'node:test'
import assert from 'node:assert/strict'
import {leagueRows} from '../frontend/league-view.js'

const team = (id, name) => ({id, name, abbrev: name.slice(0, 3).toUpperCase()})
const entry = (home, away, chance, extra = {}) => ({home, away, ours: false, chance, scores: [100, 90], projected_totals: [900, 850], ...extra})

test('ours first, then closest races; broken pairings last without invented numbers', () => {
  const [a, b, c, d, e, f, g, h] = 'ABCDEFGH'.split('').map((n, i) => team(i + 1, n))
  const rows = leagueRows({league: [entry(a, b, 90), entry(c, d, 52), entry(e, f, 30, {ours: true}),
    entry(g, h, null, {error: 'Season projection missing', scores: [null, null], projected_totals: [null, null]})]})
  assert.deepEqual(rows.map(r => r.teams[0].name), ['E', 'C', 'A', 'G'])
  assert.equal(rows[0].favorite, 1, 'away side favored below 50')
  assert.equal(rows[3].scores, null)
  assert.equal(rows[3].error, 'Season projection missing')
})

test('trend and swing come only from saved league captures', () => {
  const [a, b] = [team(1, 'Alpha'), team(2, 'Beta')]
  const data = {league: [entry(a, b, 60)], league_captures: {'1-2': [
    {captured_at: '2026-10-23T16:00:00Z', chance: 55}, {captured_at: '2026-10-23T17:00:00Z', chance: 61}]}}
  const [row] = leagueRows(data)
  assert.equal(row.swing, 6)
  assert.deepEqual(row.trend.map(t => t.chance), [55, 61])
  assert.equal(leagueRows({league: [entry(a, b, 60)]})[0].swing, null)
})

test('unchanged league captures extend through the saved report, not wall clock',()=>{
 const a=team(1,'Alpha'),b=team(2,'Beta')
 const data={captured_at:'2026-10-24T17:00:00Z',league:[entry(a,b,60)],league_captures:{'1-2':[{captured_at:'2026-10-23T17:00:00Z',chance:60}]}}
 const row=leagueRows(data)
 assert.deepEqual(row[0].trend.map(p=>p.time),[Date.parse('2026-10-23T17:00:00Z'),Date.parse(data.captured_at)])
 assert.equal(row[0].swing,0)
})

test('v2 replaces v1 on every card and its trend continues from v1 history',()=>{
 const a=team(1,'Alpha'),b=team(2,'Beta')
 const v2={chance:63,projected_totals:[1234,1194],estimated:['Fill In']}
 const data={captured_at:'2026-10-30T22:00:00Z',league:[entry(a,b,58,{v2})],
  league_captures:{'1-2':[{captured_at:'2026-10-29T17:00:00Z',chance:50},{captured_at:'2026-10-30T21:00:00Z',chance:58}]},
  league_v2_captures:{'1-2':[{captured_at:'2026-10-30T20:00:00Z',chance:61,projected_totals:[1200,1190],scores:[1,2]}]}}
 const [row]=leagueRows(data)
 assert.equal(row.chance,63);assert.deepEqual(row.totals,[1234,1194]);assert.equal(row.version,'scenario-v2');assert.deepEqual(row.estimated,['Fill In'])
 assert.deepEqual(row.trend.map(p=>[p.chance,p.version]),[[50,'scenario-v1'],[61,'scenario-v2'],[63,'scenario-v2']])
 assert.equal(leagueRows({league:[entry(a,b,58)]})[0].version,'scenario-v1','missing v2 stays labeled v1')
})

test('our card reuses private captures, flipped when we are the away side',()=>{
 const a=team(1,'Alpha'),b=team(2,'Beta')
 const data={team_ids:[2,1],captures:[{captured_at:'2026-10-30T20:00:00Z',chance:70,version:'scenario-v2',low:60,high:80,projected_totals:[900,800],scores:[1,2]},
  {captured_at:'2026-10-29T20:00:00Z',chance:50,version:'scenario-v1',projected_totals:[800,800],scores:[1,1]}],
  league:[entry(a,b,40,{ours:true,v2:{chance:30,projected_totals:[800,900]}})]}
 assert.deepEqual(leagueRows(data)[0].trend.map(p=>p.chance),[70],'flipped twice: to home side, then to ours first')
})

test('our pairing reads us first, with the odds, scores and trend flipped to our side',()=>{
  const [a, b] = [team(1, 'Them'), team(2, 'Us')]
  const data = {team_ids: [2, 1], league: [entry(a, b, 57, {ours: true, scores: [613, 590], projected_totals: [1314, 1287]})],
    league_captures: {'1-2': [{captured_at: '2026-10-23T16:00:00Z', chance: 60, low: 50, high: 70}, {captured_at: '2026-10-23T17:00:00Z', chance: 57}]}}
  const [row] = leagueRows(data)
  assert.deepEqual(row.teams.map(t => t.name), ['Us', 'Them'])
  assert.equal(row.key, '1-2', 'the link keeps ESPN order')
  assert.deepEqual([row.chance, row.scores, row.totals, row.favorite, row.swing], [43, [590, 613], [1287, 1314], 1, 3])
  assert.deepEqual(row.trend.map(t => [t.chance, t.band]), [[40, [30, 50]], [43, null]])
})
