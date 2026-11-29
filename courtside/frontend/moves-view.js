import {reviewedCandidate,swapSkip} from './swap-view.js'
// Moves as one visual story: who is out there (one per-game scale, autopilot's value first), the ways to spend this
// matchup's adds (hold, the plan, the best alternatives), then the one step to do. Display only: every
// number restates radar's planners and autopilot's values; nothing here ranks a move the planners did not.
import {valueOf} from './axes-view.js'
import {planView,secondNight} from './plan-view.js'
import {NOT_PLAYING} from './roster-view.js'
import {weekday} from './analytics-format.js'
import {playerTags} from './tag-view.js'
const finite=Number.isFinite
const ids=p=>String(p?.id??'')
// ESPN overrates: its per-game projection, on the same shrink and play rate, at least this far above
// autopilot's corrected value. Every free agent already carries the FA bias (~5), so the bar sits above it.
export const OVERRATE=8
export const FRAGILE=.3
const POOL_SIZE=8,OURS=3
// The band: autopilot's value ± one standard error of the mean of the last 10 played games (settled box
// lines), how sure the recent per-game rate is. ±1 SD (single-game spread, ~17 points wide on 2026-11-06)
// and the IQR (~11) both filled most of a 15-point scale; the SE (~6) separates players. Under three played
// games there is no band, only the value.
export function spread(rows=[]){
 const p=rows.filter(r=>!r.dnp&&finite(r.fpts)).slice(-10).map(r=>r.fpts)
 if(p.length<3)return null
 const mean=p.reduce((s,v)=>s+v,0)/p.length
 const sd=Math.sqrt(p.reduce((s,v)=>s+(v-mean)**2,0)/(p.length-1))
 return {sd,se:sd/Math.sqrt(p.length),games:p.length}
}
// One scale for every row, fitted to the values (the dots) with a quarter of their spread as padding,
// in the smallest round step that spans them in at most three intervals: a 15-23 pool reads 10-25
// or 15-25, instead of crowding the middle of 0-40. A range bar wider than the scale runs off its edge.
const STEPS=[1,2,5,10,20,50,100]
export function fitScale(rows=[]){
 const v=rows.map(r=>r.value).filter(finite)
 if(!v.length)return {min:0,max:10,ticks:[0,5,10]}
 const pad=Math.max(1,(Math.max(...v)-Math.min(...v))/4),lo=Math.min(...v)-pad,hi=Math.max(...v)+pad
 for(const step of STEPS){
  const min=Math.max(0,Math.floor(lo/step)*step),max=Math.ceil(hi/step)*step
  if((max-min)/step<=3)return {min,max,ticks:Array.from({length:(max-min)/step+1},(_,i)=>min+i*step)}
 }
 const max=Math.ceil(hi/100)*100;return {min:0,max,ticks:[0,max/2,max]}
}
// Every pool number prints with one decimal so 21 and 21.5 line up.
export const oneDecimal=v=>finite(v)?v.toFixed(1):'—'
// The one mark a row shows inline, by priority; the rest open with the row. Held is not a mark: every
// one of ours is held, and the tint already says ours.
export const MARK_ORDER=['out','fragile','denied','guarded','rotating','teammate_out','bench_risk','riser','form','overrated']
const SHORT={fragile:'Fragile'}
export function markOf(tags=[]){
 for(const key of MARK_ORDER){const t=tags.find(x=>x.key===key);if(t)return {...t,text:t.short||SHORT[key]||t.text}}
 return null
}
// A free agent who cannot play (OUT, IR, suspended): autopilot adds ACTIVE free agents only.
const health=p=>p?.health_context?.status||p?.injury||null
export const sidelined=p=>NOT_PLAYING.includes(health(p))
// Matchup days from radar's date on where this player's team plays the second night of a back-to-back.
export const b2bDays=(player,radar,sim)=>Object.keys(sim?.back_to_back||{}).sort().filter(d=>(!radar?.date||d>=radar.date)&&secondNight(sim,player?.team,d))
// Tags in a fixed order: out, riser, form, fragile, bench risk, ESPN overrates, denied, rotating, guarded, held, b2b.
// A player who cannot play is never a riser. Form is form-v1's flag (free_agent_form.py); Bench risk is
// bench-risk-v1 (tag-view.js), carrying its evidence picture: display only, unproven.
function tags(card,{value,espn},ctx){
 const id=ids(card),fw=ctx.eye?.players?.[id]?.fraud_watch,out=[],hurt=sidelined(card),riser=hurt?null:ctx.risers.get(id),form=ctx.form?.players?.[id]
 if(hurt){const back=card.injury_report?.return_date;out.push({key:'out',text:back?`Out · back ${weekday(back)}`:'Out',short:back?`Out ${weekday(back)}`:'Out',tone:'danger',title:`ESPN ${health(card).replaceAll('_',' ').toLowerCase()}${back?` · return ${back}`:' · no return date'}`})}
 if(riser)out.push({key:'riser',text:'Riser',title:`breakout-role-v1 ${riser.opportunity.toFixed(1)} vs ${riser.baseline.toFixed(1)} baseline`})
 if(form&&ctx.flagged.has(id)&&finite(form.last5))out.push({key:'form',text:`Form ${Math.round(form.last5)}`,title:`form-v1, unproven · ${form.last5.toFixed(1)}/g over ${form.last5_games} games vs ESPN ${finite(form.projection)?form.projection.toFixed(1):'?'}`})
 if(fw&&fw.fragility>=FRAGILE)out.push({key:'fragile',text:`Fragile ${Math.round(fw.fragility*100)}`,tone:'danger',title:`fraud-watch-v1, unproven · ${(fw.flags||[]).join(', ')}`})
 out.push(...playerTags(ctx.eye,card))
 if(finite(espn)&&finite(value)&&espn-value>=OVERRATE)out.push({key:'overrated',text:`ESPN +${Math.round(espn-value)}`,title:`ESPN ${espn.toFixed(1)} vs autopilot ${value.toFixed(1)} per game`})
 if(ctx.denied.has(id))out.push({key:'denied',text:'Denied',tone:'danger',title:'Owner denylist'})
 const spot=ctx.rotating.get(id)
 if(spot)out.push({key:'rotating',text:'Rotating',title:`rotating-spots-v1 spot ${spot} of ${ctx.spots}: ${ctx.held.has(id)?'held this run by a pundit or shop hold':'droppable for streaming'}`})
 if(ctx.guarded.has(id))out.push({key:'guarded',text:'Guarded',title:'Guarded hold: no plan drops him'})
 else if(ctx.held.has(id))out.push({key:'held',text:'Held',title:'Autopilot hold list'})
 const b2b=b2bDays(card,ctx.radar,ctx.sim)
 if(b2b.length)out.push({key:'b2b',text:`B2B ${b2b.map(d=>weekday(d).slice(0,2)).join(' ')}`,title:`Second night of a back-to-back: ${b2b.map(weekday).join(', ')}. Players sit more often then (docs/back-to-back.md); marked, not priced.`})
 return out
}
function context(radar,eye,breakouts,form,sim){
 const basis=radar?.add_plan?.basis
 return {radar,sim,eye,form,flagged:new Set((form?.flagged||[]).map(String)),risers:new Map((breakouts?.rows||[]).filter(r=>r.signal&&finite(r.opportunity)&&finite(r.baseline)&&r.opportunity>r.baseline).map(r=>[ids(r),r])),
  denied:new Set((radar?.denylist||[]).map(ids)),guarded:new Set((radar?.guarded_holds?.rows||[]).map(r=>ids(r.player))),held:new Set((basis?.holds||[]).map(String)),
  // rotating-spots-v1: autopilot's lowest-valued eligible players, spot 1 first; droppable unless held.
  rotating:new Map((basis?.rotating?.players||[]).map((id,i)=>[String(id),i+1])),spots:basis?.rotating?.spots??0}
}
// ESPN's per-game projection on the ros_value footing (shrink × ACTIVE play rate), so the gap is the correction.
const espnValue=(card,radar)=>{const s=radar?.model?.shrink?.factor,a=radar?.model?.availability?.ACTIVE;return finite(card?.projection)&&finite(s)&&finite(a)?card.projection*s*a:null}
// Rows sort by the value the dot draws and the number prints; the band only breaks ties. Free agents who
// cannot play sink below everyone else with their Out tag and return date.
export function poolView(radar,{eye,breakouts,autopilot,form,simulation}={}){
 if(!radar)return {rows:[],scale:fitScale([]),basis:null}
 const ctx=context(radar,eye,breakouts,form,simulation),available=new Map((radar.available||[]).map(p=>[ids(p),p]))
 const want=new Set([...(radar.add_plan?.pool?.candidates||[]).map(String),...(radar.pickup_assessment?.candidates||[]).flatMap(c=>(c.adds||[]).map(ids)),...ctx.risers.keys()])
 const row=(card,ours)=>{const v=valueOf(card,{radar,autopilot}),s=spread(eye?.recent_fpts?.[ids(card)])
  if(!finite(v.value)||!v.source.startsWith('autopilot')||(!ours&&swapSkip(card)))return null
  const espn=espnValue(card,radar),low=s?Math.max(0,v.value-s.se):v.value,high=s?v.value+s.se:v.value
  const t=tags(card,{value:v.value,espn},ctx)
  return {player:card,ours,value:v.value,source:v.source,gamesLeft:card.schedule_context?.matchup_remaining?.games??card.games_remaining_matchup,low,high,se:s?.se??null,games:s?.games??0,espn,out:!ours&&sidelined(card),tags:t,mark:markOf(t)}}
 const free=[...want].map(id=>available.get(id)).filter(p=>p&&!['ONTEAM'].includes(p.status)).map(p=>row(p,false)).filter(Boolean)
 const ours=(radar.roster_review||[]).map(p=>row(p,true)).filter(Boolean).sort((a,b)=>a.value-b.value).slice(0,OURS)
 const order=(a,b)=>a.out-b.out||b.value-a.value||b.high-a.high
 const rows=[...free.sort(order).slice(0,POOL_SIZE),...ours].sort(order)
 return {rows,scale:fitScale(rows),basis:radar.basis_values?.source||null}
}
const same=(a,b)=>a.length===b.length&&a.every(x=>b.includes(x))
// Day cells: starts gained (plan, curve) or whether the swap gains points that day (pickup rows).
const stepIds=steps=>({adds:steps.map(s=>ids(s.add)),drops:steps.map(s=>ids(s.drop))})
// Per day, the card's adds (from their own step day on) playing the second night of a back-to-back.
const secondNights=(adds,date,sim)=>adds.filter(a=>(!a.from||a.from<=date)&&secondNight(sim,a.player?.team,date)).map(a=>a.player.name)
function flags(players,radar,eye,breakouts){
 const ctx=context(radar,eye,breakouts),out=new Set()
 for(const p of players){const id=ids(p),fw=eye?.players?.[id]?.fraud_watch
  if(ctx.guarded.has(id))out.add('guarded');if(ctx.denied.has(id))out.add('denied');if(fw&&fw.fragility>=FRAGILE)out.add('fragile')
  if(p?.rotating)out.add(`spot:${p.rotating}`)}
 return [...out]
}
// Up to three ways to spend this matchup's adds, all against holding: hold, the plan, then the best
// alternatives the planners already priced (more adds on add-path's curve, schedule-swap-v2's best other
// swaps). With none priced, the best one-for-one on the shared scale shows per game, so a hold still shows
// what it turned down. The recommended card is the plan when it gains, else hold.
export function permutations(radar,simulation,{eye,breakouts,autopilot,now=Date.now()}={}){
 const plan=planView(radar,simulation,now),left=plan.budget?.remaining,today=radar?.date
 if(plan.reason)return {reason:plan.reason,cards:[],left:left??null}
 const base=(radar.add_plan?.baseline?.days||[]).filter(d=>!today||d.date>=today),dates=base.map(d=>d.date)
 const hold={key:'hold',label:'Hold',gain:0,unit:'pts',adds:0,days:dates.map(date=>({date,n:0})),flags:[],pp:0}
 const planned=plan.steps.length&&plan.steps.every(s=>!s.skip)&&plan.gain>=0?{key:'plan',label:'The plan',gain:plan.gain,unit:'pts',adds:plan.steps.length,players:plan.steps,
  days:plan.days.map(d=>({date:d.date,n:d.startsGained??null,b2b:secondNights(plan.steps.map(s=>({player:s.add,from:s.date})),d.date,simulation)})),flags:flags(plan.steps.flatMap(s=>[s.add,s.drop]),radar,eye,breakouts),pp:null}:null
 const mine=stepIds(plan.steps),alts=[]
 for(const c of radar.pickup_assessment?.candidates||[]){
  const a=(c.adds||[]).map(ids),d=(c.drops||[]).map(ids)
  if(!finite(c.matchup_gain)||c.matchup_gain<0||!reviewedCandidate(c))continue
  const card={key:`swap:${a.join('-')}:${d.join('-')}`,label:`${(c.adds||[]).map(p=>p.name).join(' + ')} for ${(c.drops||[]).map(p=>p.name).join(' + ')}`,players:(c.adds||[]).map((p,i)=>({add:p,drop:c.drops?.[i]})),
   gain:c.matchup_gain,unit:'pts',adds:c.acquisitions??a.length,days:(c.days||[]).filter(x=>!today||x.date>=today).map(x=>({date:x.date,gained:x.gain,b2b:secondNights((c.adds||[]).map(p=>({player:p})),x.date,simulation)})),flags:flags([...(c.adds||[]),...(c.drops||[])],radar,eye,breakouts),pp:c.assessment?.chance_delta_pp??null,ppVersion:c.assessment?.forecast_version}
  if(planned&&same(a,mine.adds)&&same(d,mine.drops)){planned.pp=card.pp;planned.ppVersion=card.ppVersion;continue}
  alts.push(card)
 }
 alts.sort((a,b)=>b.gain-a.gain)
 const lead=planned&&planned.gain>0?planned:hold,cards=[...[lead,...(lead===hold?[]:[hold]),...alts].slice(0,3),...irCards(radar,eye,breakouts).filter(c=>c.gain>=0)].map(c=>({...c,recommended:c===lead,left:finite(left)?left-c.adds:null}))
 // One points scale across cards (this matchup or next week); a per-game card draws on its own.
 const top=Math.max(1e-9,...cards.filter(c=>c.unit!=='/g').map(c=>Math.abs(c.gain)))
 return {reason:null,left:left??null,cap:plan.budget?.cap??null,cards:cards.map(c=>({...c,pct:c.unit!=='/g'?Math.abs(c.gain)/top*100:Math.min(100,Math.abs(c.gain)/10*100)}))}
}
// IR moves the one-for-one planners never propose (whatif.ir_moves, owner 2026-11-08): activate an IR player who is
// healthy or back by next week, or stash an OUT free agent in an open IR slot until his return. Always shown, after
// the top three, priced this matchup when it changes anything, else next week; a stash is done in ESPN.
function irCards(radar,eye,breakouts){
 const moves=Array.isArray(radar?.whatif?.ir_moves)?radar.whatif.ir_moves:[]
 return moves.filter(m=>m.add&&m.drop&&!swapSkip(m)).map(m=>{const now=finite(m.matchup_delta)&&m.matchup_delta!==0,gain=now?m.matchup_delta:m.next_week?.delta??0
  return {key:`ir:${m.kind}:${m.add.id}:${m.drop.id}`,label:m.kind==='activate'?`Activate ${m.add.name} for ${m.drop.name}`:`Stash ${m.add.name} in IR, ${m.drop.name} when he's back`,
   players:[{add:m.add,drop:m.drop}],gain,unit:now?'pts':'nw',adds:m.kind==='stash'?1:0,days:null,ros:m.ros?.per_game??null,back:m.back??null,
   flags:[...flags([m.add,m.drop],radar,eye,breakouts),...(m.espn_only?['espn']:[])],pp:null}})
}
export const nextDay=day=>{const t=new Date(`${day}T12:00:00Z`);t.setUTCDate(t.getUTCDate()+1);return t.toISOString().slice(0,10)}
// The one actionable step: today's plan step, else hold until the lock. After today's lock, tomorrow's plan
// step leads as "Tonight, for tomorrow": ESPN takes a free-agent move after the lock and makes it effective
// the next scoring period, and deciding tonight beats being sniped overnight (docs/roster-swap.md).
export function doStep(radar,simulation,now=Date.now()){
 if(!radar)return null
 const plan=planView(radar,simulation,now),lock=Date.parse(radar.roster_deadline?.deadline)
 const locked=radar.roster_deadline?.state==='locked'||(finite(lock)&&lock<=now),base={lock:finite(lock)?lock:null,locked}
 const tomorrow=radar.date?nextDay(radar.date):null,pending=radar.pending_next_day||[]
 // One paid move a night: a confirmed next-day swap (or its drop) silences tomorrow's step.
 const swapped=pending.some(m=>m.effective_date===tomorrow),gone=new Set(pending.map(m=>m.drop?.id))
 const later=locked&&!swapped&&plan.steps.find(s=>s.date===tomorrow&&!gone.has(s.drop?.id))
 if(later&&!later.skip)return {...base,step:later,action:'tomorrow',tomorrow,next:null}
 const today=plan.steps.find(s=>s.date===radar.date),step=today&&!today.skip&&!locked?today:null
 return {...base,step,action:step?'swap':'hold',skipped:today?.skip?today:later?.skip?later:null,next:step?null:plan.steps.find(s=>!s.skip&&s.date>radar.date)||null}
}
