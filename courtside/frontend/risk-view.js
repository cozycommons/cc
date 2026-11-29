// Risks to today's lineup and the matchup, one line per reason; display only.
import {healthyIR,eyeSwing} from './roster-view.js'
import {statusLabel} from './ui/state.js'
import {newsTag,absenceTag,limboTag} from './tag-view.js'
const day=v=>{const d=new Date(`${v}T12:00:00`);return Number.isFinite(+d)?d.toLocaleDateString('en-US',{month:'short',day:'numeric'}):null}
const HURT=['OUT','INJURY_RESERVE','SUSPENSION']
// rows: today's lineup players (lineupView); returns: simulation.injury_returns (the forecast's first game back).
// The player chip already shows the status, so a line names only the injury and its return. Caveats
// shared by many rows (provisional return dates, the minutes trend being eye test) are flagged per row
// and said once by the list.
export function riskRows(rows=[],returns={},eye={}){
 return (rows||[]).map(p=>{
  const lines=[],health=p.health,report=p.injury_report,note=eye?.[p.id]
  let rank=9,provisional=false,eyeTest=false
  if(healthyIR(p)){lines.push(`Healthy in IR${p.game?' with a game today':''}`);rank=0}
  if(HURT.includes(health)||health==='DAY_TO_DAY'){
   const back=health==='DAY_TO_DAY'?null:returns?.[String(p.id)]?.first_back||report?.return_date
   provisional=!!back
   lines.push([report?.type,back&&`back ${day(back)}`,p.rest_risk&&'back-to-back'].filter(Boolean).join(' · ')||(health==='DAY_TO_DAY'?'Day-to-day':statusLabel(health)))
   rank=Math.min(rank,health==='DAY_TO_DAY'?2:1)
  }
  const exits=p.health_context?.possible_injury_exits
  if(exits>0){lines.push(`${exits} possible injury exit${exits>1?'s':''}`);rank=Math.min(rank,3)}
  if(eyeSwing(note)<0){lines.push(`▼ ${Math.round(note.minutes_trend.points)}\u00a0pts a game lately, was\u00a0${Math.round(note.minutes_trend.baseline)}`);eyeTest=true;rank=Math.min(rank,4)}
  // news-watch-v1: an alert class (out long, indefinite, away, suspended, season over) or a conflict with ESPN
  // puts the player here even when ESPN lists him healthy. Unproven, display only.
  const news=newsTag(note?.news)
  if(news&&(news.alert||news.conflicts))rank=Math.min(rank,news.conflicts?0:1)
  // absence-v1: a non-injury reason, off the official report, or a repeat absence; beside the news tag.
  const absence=absenceTag(note?.absence)
  if(absence?.alert)rank=Math.min(rank,1)
  // limbo-events-v1: a team change, IR eligibility lost, or an override ending while news says away.
  const limbo=limboTag(note?.limbo)
  if(limbo)rank=Math.min(rank,limbo.kind==='ir_ineligible'?0:1)
  return lines.length||news?.alert||news?.conflicts||absence?.alert||limbo?{player:p,lines,rank,provisional,eyeTest,news,absence,limbo}:null
 }).filter(Boolean).sort((a,b)=>a.rank-b.rank||(b.player.v2??-Infinity)-(a.player.v2??-Infinity))
}
