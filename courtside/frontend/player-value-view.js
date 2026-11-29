// player-value-v1 (/api/eye-test): an unvalidated shadow. Display only; no decision, ranking or odds reads it.
const one=v=>Number.isFinite(v)?v.toFixed(1):'—'
const signed=v=>Number.isFinite(v)?`${v>0?'+':''}${v.toFixed(1)}`:'—'
const interval=g=>g&&Number.isFinite(g.mean)?`${signed(g.mean)}${Number.isFinite(g.low)?` [${signed(g.low)}, ${signed(g.high)}]`:''} · ${g.n} rows`:'no rows'
export const valueOf=eye=>Number.isFinite(eye?.player_value?.rating)?eye.player_value:null
// ROS is scheduled team games × availability: points, not credited starts.
export function valueLine(eye){const v=valueOf(eye);return v?`Player value v1 ${one(v.rating)} FPTS/game if playing · ${Number.isFinite(v.ros)?`ROS ${one(v.ros)} over ${v.ros_games??'?'} team games, before lineup fit`:'ROS unavailable (no as-of team schedule)'}`:null}
// Only the registered evaluator claims an edge; replay and an empty minutes-trend overlap never do.
export function edgeLines(card){
 if(!card)return {claim:'Scorecard unavailable',lines:[]}
 if(card.error)return {claim:card.error,lines:[]}
 const p=card.prospective||{},r=card.replay,bar=card.coverage_bar||{},shared=p.vs_trend?.n||0
 const claim=card.edge_claimed?'Edge claimed by the registered look':`No edge claimed · ${(card.status||'unknown').replaceAll('_',' ')}${card.next_look?` · next look ${card.next_look}`:''}`
 const lines=[`Prospective · ${p.rows??0} settled of ${bar.played??300} over ${p.days??0} of ${bar.calendar_days??21} days · vs matchup v2 ${interval(p.vs_matchup_v2)}`,
  `Minutes trend · ${shared} of ${bar.shared_trend??150} shared rows${shared?` · ${interval(p.vs_trend)}`:' · required before any edge'}`]
 if(r)lines.push(`Replay, no credit · vs reconstructed v2 ${interval(r.vs_matchup_v2)} · vs ESPN ${interval(r.vs_espn)} · minutes trend ${r.vs_trend?.n||0} shared`)
 const u=card.upcoming_coverage
 if(u)lines.push(`Coverage · ${u.players} frozen upcoming · ROS ${u.ros_available}/${u.players} · season-v2.1 input ${u.season_v21_input} · ROS score ${(card.ros?.status||'unknown').replaceAll('_',' ')}`)
 if(card.as_of)lines.push(`Report as of ${card.as_of}`)
 return {claim,lines}
}
// The shadow's per-game difference for one move; null unless every player has a rating.
function delta(gain,lose,players){const v=p=>valueOf(players?.[p.id])?.rating;const all=[...gain,...lose];if(!all.length||all.some(p=>!Number.isFinite(v(p))))return null;return gain.reduce((s,p)=>s+v(p),0)-lose.reduce((s,p)=>s+v(p),0)}
// One move's shadow difference, shown in its evidence; the move's rank and credited gain never read it.
export function shadowLine(gain,lose,players){const d=delta(gain||[],lose||[],players);return d===null?null:`Player value v1 shadow ${signed(d)} FPTS/game if playing · not in rankings`}
