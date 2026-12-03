import {pacificDate} from './matchup-navigation.js'
import {ageText,ptHint} from './ui/state.js'
const finite=Number.isFinite
const ADDS=new Set(['ADD','WAIVER ADD'])
// Home and Radar consumers share selection; a blocked shadow cannot hide the market.
export function pickupView(data){
 const blocked=[data?.add_plan,data?.pickup_assessment].filter(p=>p&&(p.status==='blocked'||p.blocked_reason))
 const blockedReason=[...new Set(blocked.map(p=>p.blocked_reason||'Planner unavailable'))].join(' · ')||null
 const watch=blockedReason?data?.market:data?.pickup_assessment||data?.market
 return {watch,shadow:!!watch?.version?.startsWith('schedule-swap-v2'),blockedReason,
  label:blockedReason?'Legacy market · Read-only candidates · Owner yes required for every exact swap':null}
}
export const POSITIONS={1:'PG',2:'SG',3:'SF',4:'PF',5:'C'}
export function countdown(value,now=Date.now()){
 const time=Date.parse(value)
 if(!finite(time))return null
 const minutes=Math.floor((time-now)/60000)
 if(minutes<0)return 'passed'
 if(minutes<60)return `${minutes}m`
 if(minutes<2880)return `${Math.floor(minutes/60)}h ${minutes%60}m`
 return `${Math.floor(minutes/1440)}d ${Math.floor(minutes%1440/60)}h`
}
export const clock=value=>{const d=new Date(value);return finite(+d)?d.toLocaleString('en-US',{weekday:'short',hour:'numeric',minute:'2-digit'}):'—'}
export const ago=(ms,now=Date.now())=>finite(ms)?ageText(Math.max(0,Math.floor((now-ms)/60000))):'—'
// Adds remaining reads the ESPN counter; a missing cap is said out loud, never shown as a guess.
export function addsValue(rules,asOf){
 if(!rules)return {value:'?',title:'Acquisition rules not captured'}
 if(finite(rules.remaining_matchup))return {value:`${rules.remaining_matchup} left`,title:[`${rules.used_matchup} of ${rules.cap} used`,rules.source||'ESPN',rules.counter_basis].filter(Boolean).join(' · ')}
 const verified=rules.last_verified||asOf
 if(rules.counter_verified)return {value:`${rules.used_matchup} used`,title:`Cap unverified · last verified ${verified?verified.slice(0,10):'never'}`}
 return {value:'?',title:`Counter unverified · last verified ${verified?verified.slice(0,10):'never'}`}
}
// One timeline row per ESPN transaction, newest first, grouped by Pacific date.
export function activityDays(events=[],teams=[],now=Date.now(),limit=40){
 const byId=new Map((teams||[]).map(t=>[t.id,t]))
 const rows=(events||[]).filter(e=>e&&!e.lineup_only&&finite(e.date)&&e.date<=now+60000&&e.actions?.some(a=>a.kind!=='LINEUP')).sort((a,b)=>b.date-a.date).slice(0,limit).map(e=>{
  const actions=e.actions.filter(a=>a.kind!=='LINEUP'),team=byId.get(actions[0]?.team_id)||{id:actions[0]?.team_id,name:actions[0]?.team||'Team'}
  const player=a=>({id:a.player_id,name:a.player,pos:POSITIONS[a.position],injury:null})
  return {id:e.id,time:e.date,team,adds:actions.filter(a=>ADDS.has(a.kind)).map(player),drops:actions.filter(a=>a.kind==='DROP').map(player),trades:actions.filter(a=>a.kind==='TRADE').map(a=>({...player(a),to:a.to_team})),waiver:actions.some(a=>a.kind==='WAIVER ADD')}
 })
 const days=new Map()
 for(const row of rows){const date=pacificDate(row.time);if(!days.has(date))days.set(date,{date,rows:[]});days.get(date).rows.push(row)}
 return [...days.values()]
}
const STYLE={streamer:'Streamer',holder:'Holder',balanced:'Mixed'}
export function managerRows(data){
 return (data?.managers||[]).map(m=>({...m,ours:m.id===data?.our_team,styleLabel:STYLE[m.style]||'?',chased:m.positions_known?m.positions_chased.join('/'):'?'}))
}
export function availabilityLabel(availability,now=Date.now()){
 if(!availability)return {label:'?',title:'Availability not captured'}
 if(availability.state==='free_agent')return {label:'FA now',title:'Free agent; add clears at the daily lock'}
 if(!availability.clears_at)return {label:'Waivers',title:'Waiver clear time unverified'}
 const left=countdown(availability.clears_at,now)
 return {label:left==='passed'?'Cleared':`Clears ${left}`,title:`Waivers clear ${clock(availability.clears_at)}${ptHint(availability.clears_at)}`}
}
export function blunderRows(data,now=Date.now()){
 const block=data?.blunders
 const reason=data?.error||(!data?'Waiting for capture':null)||(!block?'Dropped-player screen not captured; refresh Radar':null)||block?.blocked_reason||null
 if(reason)return {reason,rows:[],worst:block?.worst||null}
 return {reason:null,worst:block.worst,window:block.window_days,rows:(block.rows||[]).map(r=>({...r,availabilityLabel:availabilityLabel(r.availability,now),since:ago(r.dropped_at,now),delay:finite(Date.parse(r.first_seen))&&finite(r.dropped_at)?Math.max(0,Math.round((Date.parse(r.first_seen)-r.dropped_at)/60000)):null}))}
}
export function waiverView(data,now=Date.now()){
 const w=data?.waivers
 const reason=data?.error||(!data?'Waiting for capture':null)||(!w?'Waiver clock not captured; refresh Radar':null)
 if(reason)return {reason,players:[]}
 const next=countdown(w.next_process,now)
 return {reason:null,players:(w.players||[]).map(p=>({...p,clearsIn:countdown(p.clears_at,now),clearsAt:p.clears_at?clock(p.clears_at):null})),
  nextProcess:{value:next??'?',title:w.next_process?`${clock(w.next_process)}${ptHint(w.next_process)} · ${(w.process_days||[]).map(d=>d.slice(0,3)).join(', ')} ${w.process_hour??'?'}:00 · ${w.waiver_hours??'?'}h waivers`:'Processing schedule not captured'},
  priority:{value:finite(w.our_priority)?w.our_priority:'?',title:w.priority_basis||'Unverified'},type:w.type}
}
const VERDICT={'accept-worthy':'Accept',decline:'Decline',counter:'Counter'}
export function offerRows(data,now=Date.now()){
 return (data?.incoming_offers||[]).filter(o=>!finite(o.expires_at)||o.expires_at>now).map(o=>({...o,verdictLabel:VERDICT[o.verdict]||'Review',expiresIn:finite(o.expires_at)?countdown(new Date(o.expires_at).toISOString(),now):null,
  ours:finite(o.private_gain)?o.private_gain:null,theirs:finite(o.partner_public_gain)?o.partner_public_gain:null,
  odds:[['Courtside','our_playoff_before','our_playoff_after'],['ESPN','public_playoff_before','public_playoff_after']].filter(([,a,b])=>finite(o[a])&&finite(o[b])).map(([lens,a,b])=>({lens,before:o[a],after:o[b]})),oddsForecast:o.odds_forecast?.label||'Season v1'}))
}
// Display-only depth facts; no projection or sorting inputs.
export function pickupRole(player){
 const context=player?.role_context,game=context?.games?.find(g=>g.date===context.game_date)||context?.games?.[0],status=context?.status||'unknown'
 const ahead=game?.ahead||[],direct=ahead.filter(p=>p.directly_ahead)
 const opening=direct.find(p=>p.status==='out')
 const primary=(context?.positions||[]).find(p=>status==='opening'&&p.position===opening?.position)||[...(context?.positions||[])].sort((a,b)=>a.rank-b.rank)[0]
 const positions=primary?`#${primary.rank} ${primary.position}`:''
 const unique=rows=>[...new Map(rows.map(p=>[p.id,p])).values()]
 const name=p=>p.short_name||p.name||`Player #${p.id}`
 const dependent=unique(direct.filter(p=>['questionable','day_to_day','may_return','probable'].includes(p.status)))
 const facts=unique(direct.filter(p=>['out','doubtful','questionable','may_return'].includes(p.status))).map(p=>`${name(p)} ${p.status==='may_return'?'may return':p.status}`).join(' · ')
 const label=status==='role_dependent'&&dependent.length?`Role depends on ${dependent.map(name).join(', ')}`:[positions,facts].filter(Boolean).join(' · ')
 const flag=status==='opening'?'Opening':status==='role_dependent'?'Role depends':null
 const sources=Object.entries(context?.fetched_at||{}).filter(([,v])=>v).map(([k,v])=>`${k} ${v}`).join(' · ')
 return {status,flag,label:status==='unknown'?`${positions?positions+' · ':''}Role unavailable`:label||'Role unavailable',
  title:[game?.date,context?.reason,'Evidence only; no projection boost',sources].filter(Boolean).join(' · ')}
}
// Guarded holds (owner, 2026-11-06): one "Consider" line per guarded player when a single free agent beats
// him by the radar's threshold on autopilot's per-game values. A warning only, never a plan step or a yes.
// The owner denylist (`courtside autopilot --deny`): no plan, pickup row or autopilot run adds these players.
export function denyRows(data){
 return (data?.denylist||[]).map(e=>({key:e.id,text:`${e.name||`Player #${e.id}`}${e.until?` until ${e.until}`:''}`,title:e.reason||''}))
}
// Which values the planners ranked on: autopilot's corrected basis, or ESPN's when it was unavailable.
export function basisLabel(plan){
 const b=plan?.basis
 if(!b)return 'ESPN values'
 if(b.source!=='autopilot')return 'ESPN values · autopilot basis unavailable'
 return ['Autopilot values',b.fa_bias==='ok'?`FA −${b.fa_bias_applied}`:'FA bias thin',`minutes ${b.minutes_trend}`].join(' · ')
}
export function guardedWarnings(data){
 const g=data?.guarded_holds
 return (g?.rows||[]).filter(r=>r.level&&r.add&&finite(r.gap)).map(r=>({key:r.player.id,strong:r.level==='strong',
  text:`Consider: ${r.add.name} over ${r.player.name}, +${r.gap.toFixed(1)}/game`,
  title:`${r.player.name} is a guarded hold: no plan or pickup drops him. ${r.add.name} ${r.add_value.toFixed(1)} vs ${r.value.toFixed(1)} per game; warns at +${g.consider}, strong at +${g.strong}. ${g.basis}`}))
}
