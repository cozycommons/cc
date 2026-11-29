// add-path-v1.2's remaining plan for Moves: each step's day, the swap, both players' games from that day
// to the matchup end, and the credited starts and points the whole plan gains each day over holding.
// Display only; a plan authorizes nothing. radar: /api/radar; sim: /api/simulation (schedule, back_to_back).
// A second night: the player's team also played the day before (server back_to_back). Players sit more often
// then (docs/back-to-back.md); it is marked, never priced. null when the day or team is unknown.
export const secondNight=(sim,team,date)=>{const t=sim?.back_to_back?.[date];return !t||!Number.isFinite(team)?null:t.includes(team)}
import {sheetView} from './player-sheet.js'
import {eyeLines} from './roster-view.js'
import {swapSkip} from './swap-view.js'
// The roster a plan was built for (the server's roster_ids) against the freshest membership the app has
// (/api/roster-sync roster_ids). On a mismatch the plan names the old roster: show REPLANNING instead of its
// steps until Radar's recapture lands. Unknown ids on either side are no evidence of a change.
export const REPLANNING='Roster changed, replanning'
export function rosterChanged(planned,latest){
 if(!Array.isArray(planned)||!Array.isArray(latest))return false
 const ids=new Set(planned.map(String));return ids.size!==new Set(latest.map(String)).size||latest.some(id=>!ids.has(String(id)))
}
export function planView(radar,sim,now=Date.now()){
 const plan=radar?.add_plan
 if(!plan)return {reason:'Add plan not captured',steps:[],version:'add-path'}
 const budget=plan.budget||{},today=radar.date,limit=Date.parse(radar.fresh_until)||Date.parse(radar.as_of)+900000
 const base={budget,gain:plan.plan?.gain??null,through:plan.matchup_through||null,label:plan.label||null,version:plan.version||'add-path',basis:plan.basis||null,stale:!!radar.stale||!(now<=limit)}
 if(plan.blocked_reason)return {...base,reason:plan.blocked_reason,steps:[]}
 const held=new Map((plan.baseline?.days||[]).map(d=>[d.date,d]))
 const days=(plan.plan?.days||[]).filter(d=>!today||d.date>=today).map(d=>{const was=held.get(d.date);return {date:d.date,starts:d.credited_starts,
  startsGained:was?d.credited_starts-was.credited_starts:null,pointsGained:was?Math.round((d.points-was.points)*100)/100:null}})
 // A day missing from the cached schedule is unknown, not a night off.
 const plays=(p,date)=>{const teams=sim?.schedule?.[date];return !teams||!Number.isFinite(p?.team)?null:teams.includes(p.team)}
 const steps=(plan.plan?.steps||[]).filter(s=>!today||s.effective_date>=today).map(s=>{
  const from=days.filter(d=>d.date>=s.effective_date).map(d=>({...d,add:plays(s.add,d.date),drop:plays(s.drop,d.date),
   addSecond:secondNight(sim,s.add?.team,d.date),dropSecond:secondNight(sim,s.drop?.team,d.date)})),games=k=>from.some(d=>d[k]==null)?null:from.filter(d=>d[k]).length
  const b2b=k=>from.filter(d=>d[k]&&d[`${k}Second`]).length
  return {...s,skip:swapSkip(s),key:`${s.effective_date}:${s.add?.id}:${s.drop?.id}`,date:s.effective_date,days:from,addGames:games('add'),dropGames:games('drop'),addB2b:b2b('add'),dropB2b:b2b('drop')}})
 return {...base,reason:null,steps,days}
}
const mean=rows=>rows.length?rows.reduce((s,v)=>s+v,0)/rows.length:null
// One side of a step's sheet: the player sheet's view (health, box lines, minutes trend) plus the last
// five played games and only the pundit takes from the eye test, which stays display only.
export function planSide(player,feeds){
 const v=sheetView(player,feeds),played=v.recent.filter(r=>!r.dnp&&Number.isFinite(r.fpts)).slice(-5)
 return {...v,last5:played.length?{games:played.length,fpts:mean(played.map(r=>r.fpts)),minutes:mean(played.map(r=>r.minutes).filter(Number.isFinite))}:null,
  takes:eyeLines({takes:feeds?.eye?.players?.[v.id]?.takes||[]})}
}
