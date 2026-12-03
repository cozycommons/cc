// One planned or proposed swap as the owner's next action: ESPN's own add/drop page for it, the
// preview command, and whether it still needs doing. Display only; nothing here submits.
import {swapSkip} from './swap-view.js'
import {ptHint} from './ui/state.js'
const ESPN='https://fantasy.espn.com/basketball'
const id=v=>Number.isInteger(v)&&v>0
// ESPN's add button routes to /rosterfix: players= the add, outgoingPlayers= the drop (preselected),
// type=claim for a waiver player. Verified 2026-11-06; mirrors backend courtside/espn_links.add_url.
// espn: /api/radar's {league_id, season, team_id}.
export function espnAddUrl(espn,step){
 const add=step?.add?.id,drop=step?.drop?.id
 if(![espn?.league_id,espn?.season,espn?.team_id,add].every(id))return null
 const q=new URLSearchParams({leagueId:espn.league_id,seasonId:espn.season,teamId:espn.team_id,players:add,type:step.add.status==='WAIVERS'?'claim':'add'})
 if(id(drop))q.set('outgoingPlayers',drop)
 return `${ESPN}/rosterfix?${q}`
}
// Python's shlex.quote, so the command reads the same as out_starter's.
export const shellQuote=s=>{s=String(s??'');return /^[\w@%+=:,./-]+$/.test(s)?s:`'${s.replaceAll("'","'\"'\"'")}'`}
// Preview first (docs/roster-swap.md); --apply only after the owner's yes. nextDay: after today's lock, the
// move ESPN makes effective tomorrow (docs/roster-swap.md, next-day mode). A WAIVERS add is a claim that
// processes when waivers run, so it gets the waiver preview and never --next-day.
export const swapCommand=(step,{nextDay=false}={})=>{
 if(!step?.add?.name||!step?.drop?.name)return null
 const players=`--add ${shellQuote(step.add.name)} --drop ${shellQuote(step.drop.name)}`
 return step.add.status==='WAIVERS'?`courtside waiver ${players}`:`courtside swap ${players}${nextDay?' --next-day':''}`
}
// The step's lock: today's roster deadline on its own day, else its own submit_before when that is a time.
export function stepLock(step,radar){
 const day=step?.effective_date,deadline=radar?.roster_deadline
 const at=Date.parse(day&&deadline?.date===day?deadline.deadline:step?.submit_before)
 return Number.isFinite(at)?at:null
}
const ADDS=new Set(['ADD','WAIVER ADD'])
// Done: the add is on our roster in the latest capture, or we added him since the step was proposed (a
// next-day add stays off today's roster until tomorrow). Gone: another team added him after the step was
// proposed (since, ms) and he is not back in the pool. Lock passed: the step's day has locked. Else Not done.
export function stepStatus(step,radar,{now=Date.now(),since=0}={}){
 const add=step?.add?.id,ours=radar?.our_team
 const added=team=>(radar?.events||[]).some(e=>e.date>=since&&(e.actions||[]).some(a=>a.player_id===add&&ADDS.has(a.kind)&&team(a.team_id)))
 if((radar?.roster_review||[]).some(p=>p.id===add)||(ours!=null&&added(t=>t===ours)))return {key:'done',label:'Done',tone:'success'}
 const pooled=(radar?.available||[]).some(p=>p.id===add)
 const taken=added(t=>t!==ours)
 if(taken&&!pooled)return {key:'gone',label:'Gone',tone:'danger'}
 const lock=stepLock(step,radar)
 if((Number.isFinite(lock)&&lock<=now)||(radar?.date&&step?.effective_date<radar.date))return {key:'locked',label:'Lock passed',tone:'muted'}
 return {key:'open',label:'Not done',tone:'home'}
}
// A skipped proposal has no link or command, even while the roster is open.
export function stepActionsView(step,radar,{now=Date.now(),since=0,nextDay=false}={}){
 const skip=swapSkip(step)
 if(skip)return {status:{key:'skip',label:'Skip',tone:'muted',reason:skip},url:null,command:null,lock:null}
 const status=stepStatus(step,radar,{now,since}),open=status.key==='open'
 return {status,url:open?espnAddUrl(radar?.espn,step):null,command:open?swapCommand(step,{nextDay}):null,
  lock:open&&!nextDay?stepLock(step,radar):null}
}
const localDay=t=>new Date(t).toDateString()
// Viewer's clock, weekday when not today, with the Pacific hint the other deadlines carry.
export const lockLabel=(lock,now=Date.now())=>`${new Date(lock).toLocaleString([],{...(localDay(lock)===localDay(now)?{}:{weekday:'short'}),hour:'numeric',minute:'2-digit'})}${ptHint(lock)}`
