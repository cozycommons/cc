// streaming-v1 as text: one line per manager and the odds beside the roster-only odds. Display only.
import {signedFantasy,winPercentages} from './analytics-format.js'
const one=v=>Number.isFinite(v)?String(Math.round(v*10)/10):'?'
// Adds left this matchup from the saved ESPN counter, the budget both bases spend; never an expected count.
export const addsLeft=t=>Number.isInteger(t?.cap)&&Number.isInteger(t?.used)?Math.max(0,t.cap-t.used):null
// Our line reads the current add-path-v1 plan when the forecast matched it; every other line reads
// trailing habits, an average that can be fractional ("≈0.5 more adds"), so the budget sits beside it.
export function streamingTeamLine(t,name){
 const left=addsLeft(t),plan=t?.forecast_basis==='current plan',future=t?.future_adds
 const basis=plan?`current plan, ${t.planned_adds} add${t.planned_adds===1?'':'s'}`:!Number.isFinite(future)?'trailing habits unknown':future===0?'trailing habits, no more adds':`trailing habits ≈${one(future)} more add${future===1?'':'s'} × ${one(t.remaining_gain_per_add)} pts (${t.gain_samples}${t.gain_basis==='simple'?' simple':''} samples)`
 return `${name} ${t?.points==null?'?':signedFantasy(t.points)} · ${basis} · ${left==null?'adds left ?':`${left} of ${t.cap} adds left`}`
}
// Win percentages with streaming for a pairing whose teams read in the same order as the estimate.
export function streamingOdds(s,final=false){return s?.status==='estimate'&&Number.isFinite(s.chance)?winPercentages(s.chance,final):null}
// A League card's estimate: ours is the top-level overlay (us first, as the card reads), others by ESPN key.
export const leagueStreaming=(data,row)=>row.ours?data?.streaming:data?.streaming?.league?.[row.key]||null
// rival-spots-v1 (shadow): a rival's expected stream points on its own empty-start days, adds left and who goes next.
export function rivalSpotsLine(t){
 const out=t?.next_turnover?.player,adds=Number.isFinite(t?.expected_adds)&&Number.isInteger(t?.cap_left)?`≈${one(t.expected_adds)} of ${t.cap_left} adds left`:'adds left ?'
 return `${t?.name||'Rival'} ${t?.points==null?'?':signedFantasy(t.points)} · ${adds}${out?` · next out ${out}`:''}`
}
// One bar per remaining day, scaled to the largest day; empty starts ride along for the title.
export function rivalSpotsDays(t){
 const days=(t?.days||[]).filter(d=>Number.isFinite(d?.expected_points)),top=Math.max(1,...days.map(d=>d.expected_points))
 return days.map(d=>({date:d.date,points:d.expected_points,empty:d.empty_starts,first:d.p_first_add,pct:Math.round(d.expected_points/top*100)}))
}
