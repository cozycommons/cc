import {pacificDate,leagueCaptures} from './matchup-navigation.js'
import {pair} from './analytics-format.js'

// One card per head-to-head pairing; ours first, then the closest races.
export function leagueRows(data) {
  return (data.league || []).map(entry => {
    const key = `${entry.home.id}-${entry.away.id}`
    const trend = leagueCaptures(data,key,entry).filter(c => Number.isFinite(c.chance)).map(c => ({time: Date.parse(c.captured_at), date:c.scoring_date||pacificDate(c.captured_at), chance: c.chance, band:Number.isFinite(c.low)&&Number.isFinite(c.high)?[c.low,c.high]:null,version:c.version}))
    const model = entry.v2 || entry, chance = Number.isFinite(model.chance) ? model.chance : null
    return {key, ours: entry.ours, error: entry.error || null, teams: [entry.home, entry.away], version: entry.v2 ? 'scenario-v2' : 'scenario-v1',
      scores: pair(entry.scores) ? entry.scores : null, totals: pair(model.projected_totals) ? model.projected_totals : null,
      chance, favorite: chance == null ? null : chance === 50 ? -1 : chance > 50 ? 0 : 1,
      estimated: model.estimated || [],
      swing: trend.length > 1 ? trend.at(-1).chance - trend[0].chance : null, trend}
  }).map(row => ourSideFirst(row, data)).sort((a, b) => (b.ours - a.ours) || (a.chance == null) - (b.chance == null) || Math.abs(a.chance - 50) - Math.abs(b.chance - 50))
}

// Our pairing reads us first in our own color, as Home does; the key (and so the link) keeps ESPN's order.
function ourSideFirst(row, data) {
  if (!row.ours || data.team_ids?.[0] == null || row.teams[0].id === data.team_ids[0]) return row
  const flip = v => v == null ? v : 100 - v, swap = v => v ? [v[1], v[0]] : v
  return {...row, teams: swap(row.teams), scores: swap(row.scores), totals: swap(row.totals), chance: flip(row.chance),
    favorite: row.favorite == null || row.favorite === -1 ? row.favorite : 1 - row.favorite, swing: row.swing == null ? null : -row.swing,
    trend: row.trend.map(t => ({...t, chance: flip(t.chance), band: t.band ? [100 - t.band[1], 100 - t.band[0]] : null}))}
}

// Owner order is explicit; league home/away ordering never changes our scenario basis.
export function ownMatchupTeams(data) {
  const entry=(data.league||[]).find(e=>e.ours)
  return (data.team_ids||[null,null]).map((id,side)=>{
    const team=entry && [entry.home,entry.away].find(t=>t.id===id)
    return team||{id,name:data.teams?.[side]||'Team',logo:null}
  })
}
