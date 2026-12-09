// "Since you last looked": Home's change line against the last snapshot this browser saw. Display only;
// the snapshot is ours from today's ESPN roster, the matchup capture and autopilot's journal.
import {surname} from './analytics-format.js'
export const SEEN_KEY='courtside.seen.v1'
const HURT=['OUT','INJURY_RESERVE','SUSPENSION']
// null until both the matchup and today's roster are in, so a half-loaded page never becomes the baseline.
export function seenSnapshot({simulation,today,runs},now=Date.now()){
 if(!simulation?.days?.length||!Array.isArray(today?.players))return null
 return {at:now,matchup:simulation.matchup_id??null,ours:Number.isFinite(simulation.scores?.[0])?simulation.scores[0]:null,chance:Number.isFinite(simulation.days.at(-1)?.chance)?simulation.days.at(-1).chance:null,
  players:Object.fromEntries(today.players.map(p=>[p.id,{name:p.name,health:p.injury||'UNKNOWN'}])),
  swaps:(runs||[]).filter(r=>r.status==='swapped').map(r=>r.recorded_at).filter(Boolean)}
}
// Each change since prev, biggest first: points, odds, health, autopilot's submitted swaps, other adds.
export function sinceParts(prev,cur,runs=[]){
 if(!prev||!cur)return []
 const parts=[],same=prev.matchup===cur.matchup,names=Object.values(cur.players).map(p=>p.name)
 if(same&&Number.isFinite(prev.ours)&&Number.isFinite(cur.ours)&&Math.round(cur.ours-prev.ours)!==0)parts.push(`${cur.ours>prev.ours?'+':''}${Math.round(cur.ours-prev.ours)} pts`)
 if(same&&Number.isFinite(prev.chance)&&Number.isFinite(cur.chance)&&Math.round(prev.chance)!==Math.round(cur.chance))parts.push(`odds ${Math.round(prev.chance)}→${Math.round(cur.chance)}%`)
 for(const [id,p] of Object.entries(cur.players)){const was=prev.players?.[id];if(!was||was.health===p.health)continue;const who=surname(p.name,names)
  if(HURT.includes(p.health)&&!HURT.includes(was.health))parts.push(`${who} ruled out`)
  else if(p.health==='DAY_TO_DAY'&&was.health==='ACTIVE')parts.push(`${who} day-to-day`)
  else if(p.health==='ACTIVE'&&(HURT.includes(was.health)||was.health==='DAY_TO_DAY'))parts.push(`${who} cleared`)}
 const seen=new Set(prev.swaps||[]),swapped=(runs||[]).filter(r=>r.status==='swapped'&&r.recorded_at&&!seen.has(r.recorded_at)&&Date.parse(r.recorded_at)>prev.at),auto=new Set(swapped.map(r=>String(r.step?.add?.id)))
 for(const r of swapped)parts.push(`autopilot swapped ${surname(r.step?.add?.name,names)} in`)
 for(const [id,p] of Object.entries(cur.players))if(prev.players&&!prev.players[id]&&!auto.has(id))parts.push(`${surname(p.name,names)} added`)
 return parts
}
export function readSeen(storage=globalThis.localStorage){try{const v=JSON.parse(storage?.getItem(SEEN_KEY)||'null');return v&&typeof v==='object'?v:null}catch{return null}}
export function writeSeen(snapshot,storage=globalThis.localStorage){try{storage?.setItem(SEEN_KEY,JSON.stringify(snapshot))}catch{}}
