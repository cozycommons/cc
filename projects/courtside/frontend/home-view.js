import {swapSkip,reviewedCandidate} from './swap-view.js'
import {pair} from './analytics-format.js'
import {pickupView} from './radar-view.js'
import {ptHint} from './ui/state.js'
// Only finished games can be graded; an in-progress zero is not a DNP.
export function dailyView(day,side){
 const players=(day?.players?.[side]||[]).map(p=>{const expected=p.pregame_expected??p.expected,finished=day.state==='final'||p.game?.state==='post';return {...p,delta:finished&&Number.isFinite(p.actual)&&Number.isFinite(expected)?p.actual-expected:null}})
 const graded=players.filter(p=>Number.isFinite(p.delta))
 const best=graded.filter(p=>p.delta>0).sort((a,b)=>b.delta-a.delta).slice(0,3)
 const worst=graded.filter(p=>p.delta<0).sort((a,b)=>a.delta-b.delta).slice(0,3)
 const swings=[...best,...worst].sort((a,b)=>b.delta-a.delta)
 const scheduled=players.length,finished=players.filter(p=>day.state==='final'||p.game?.state==='post')
 return {swings,actual:day?.actual?.[side],expected:day?.counting_expected?.[side]??day?.baseline?.[side]??day?.average?.[side],games:finished.some(p=>!Number.isFinite(p.box?.min))?'?':finished.filter(p=>p.box.min>0).length,available:scheduled,zeros:[...finished.filter(p=>p.actual===0||p.box?.min===0||['OUT','INJURY_RESERVE'].includes(p.injury)),...(day?.lineup?.[side]?.left_out||[]).filter(p=>['ir','out'].includes(p.reason)).map(p=>({...p,injury:p.injury||(p.reason==='out'?'OUT':'UNKNOWN')}))].filter(p=>!swings.some(s=>s.id===p.id))}
}
export function streamRows(data,now=Date.now(),form=null){
 const view=pickupView(data),{watch,shadow}=view,deadline=data?.roster_deadline,when=Date.parse(deadline?.deadline)
 // Fresh until the radar's scheduled refresh is overdue (fresh_until), else 15 minutes.
 const limit=Number.isFinite(Date.parse(data?.fresh_until))?Date.parse(data.fresh_until):Date.parse(data?.as_of)+900000,age=now-Date.parse(data?.as_of)
 const reason=data?.error||data?.stale_reason||watch?.blocked_reason||(watch?.missing_projections?.length?`Missing projections: ${watch.missing_projections.join(', ')}`:null)||(data?.stale||!Number.isFinite(age)||now>limit?'Snapshot stale':null)||(!data?'Waiting for capture':null)||(!watch?'Stream assessment not captured':null)||(data?.rules?.remaining_matchup===0?'No adds remaining':null)||(deadline?.state==='locked'||Number.isFinite(when)&&now>=when?'Daily add deadline passed':null)
 if(reason)return {...view,reason,rows:[]}
 // A pickup never drops a player autopilot holds (the hold list, guarded holds included): that is not a pickup.
 const held=new Set([...(data?.add_plan?.basis?.holds||[]),...(data?.guarded_holds?.rows||[]).map(r=>r.player?.id)].map(String))
 const healthy=c=>(c.adds||[c.add]).every(p=>(p?.health_context?.status||p?.injury)==='ACTIVE')&&(c.drops||[c.drop]).every(p=>!held.has(String(p?.id)))&&reviewedCandidate(c)
 const candidates=(watch?.candidates||[]).filter(c=>(shadow?(c.matchup_gain>0||c.after_matchup_gain>0):c.gain>0)&&healthy(c))
 const rows=(shadow?candidates:candidates.sort((a,b)=>(b.assessment?.chance_delta_pp??-Infinity)-(a.assessment?.chance_delta_pp??-Infinity)||b.gain-a.gain)).slice(0,5)

 return {...view,reason:null,rows:shadow?withForm(rows,form,data.as_of,c=>(c.matchup_gain>0||c.after_matchup_gain>0)&&healthy(c)):rows}
}
// form-v1 rows (free_agent_form.py) join the planner's five: the same planner on the same snapshot, with
// flagged free agents on form, so they pass the same screen and rank by the same key. A form row that is
// a planner package already shows once, as the planner row carrying its form gain. An unproven form row
// never leads while a planner row exists; it ranks among the others.
const packageKey=c=>`${(c.adds||[c.add]).map(p=>p.id).sort().join('-')}:${(c.drops||[c.drop]).map(p=>p.id).sort().join('-')}`
function withForm(rows,form,asOf,keep){
 if(!form?.rows?.length||form.as_of!==asOf)return rows
 const extra=new Map(form.rows.filter(keep).map(c=>[packageKey(c),{...c,form:true}]))
 const merged=rows.map(c=>{const f=extra.get(packageKey(c));extra.delete(packageKey(c));return f?{...c,form_gain:f.matchup_gain}:c})
 const first=form.ranking!=='seven_day_points',primary=c=>first?c.matchup_gain:c.gain
 const ranked=[...merged,...extra.values()].sort((a,b)=>primary(b)-primary(a)||b.gain-a.gain),lead=ranked.find(c=>!c.form)
 return lead?[lead,...ranked.filter(c=>c!==lead)]:ranked
}
const fixed=v=>Number.isFinite(v)?v.toFixed(1):'—'
// The ESPN projection beside form-v1 for one player in a Moves row; null when form-v1 has no entry.
export function formLine(player,form){
 const f=form?.players?.[player?.id]
 if(!f)return null
 return {text:`proj ${fixed(f.projection)} · form ${fixed(f.last5)}`,
  detail:`${player.name}: form-v1 ${fixed(f.last5)}/g over ${f.last5_games} games · ${fixed(f.days15)}/g over ${f.days15_games} in 15 days · ${f.games_left??'?'} left this matchup · ESPN proj ${fixed(f.projection)}`}
}
// Snipe risk (snipe_risk.py, App rule) for one add: a chip only while rising, the numbers in the details.
export function snipeLine(player,snipe){
 const s=snipe?.players?.[player?.id]
 if(!s)return null
 const change=Number.isFinite(s.percent_change)?`${s.percent_change>=0?'+':''}${s.percent_change.toFixed(1)}`:'?'
 return {chip:s.label.startsWith('rising')?s.label:null,
  detail:`${player.name}: owned ${Number.isFinite(s.percent_owned)?`${s.percent_owned.toFixed(0)}%`:'?'} · ${change} ESPN % change · ${snipe.rival_adds_24h??'?'} rival adds in 24h · ${s.label} (App rule)`}
}
// The server's empty_start (out_starter.py): an OUT player costs a start today, the bench cannot cover it
// and an add before the lock can. Its line names the hole and add-path-v1's step for today, so a swap
// that fills it reads as the fix; the row that is exactly that swap carries the same note.
export function emptyStart(data,now=Date.now()){
 const hole=data?.empty_start,deadline=Date.parse(hole?.deadline)
 if(!hole?.out?.length||!(deadline>now))return null
 const names=hole.out.map(p=>p.name),who=names.length<3?names.join(' and '):`${names.slice(0,-1).join(', ')} and ${names.at(-1)}`
 const bench=`${hole.empty_starts} empty start${hole.empty_starts===1?'':'s'}, no bench player can cover`
 const path=data.add_plan?.plan?.steps||[],candidate=hole.step
 const step=path.find(s=>!swapSkip(s)&&s.effective_date===data.date&&s.add?.id===candidate?.add?.id&&s.drop?.id===candidate?.drop?.id),gain=Number.isFinite(step?.gain)?` (${step.gain>=0?'+':''}${step.gain.toFixed(1)} credited pts today)`:''
 return {text:`${who} ${names.length===1?'is':'are'} OUT today: ${bench}.`,fill:step?`Add ${step.add.name}, drop ${step.drop.name} fills it${gain}.`:"Add-path's step for today doesn't fill it; check the pool below.",
  command:step?hole.command:null,addId:step?.add?.id,dropId:step?.drop?.id}
}
export const fillsEmptyStart=(hole,adds,drops)=>!!hole?.addId&&samePackage(adds,drops,[hole.addId],[hole.dropId])
// Ordinary closed states read as text; a Blocked disclosure is for failures.
export const CLOSED=['Daily add deadline passed','No adds remaining']
// This matchup shows while it has a swap to weigh or a failure to report; closed or empty, it hides.
// Past the add lock no swap can happen today, so a stale snapshot is no failure worth showing; a feed
// error still is. Hold is this horizon's baseline (0 pts, 0 pp), so its row shows only beside a swap.
export function streamSection(result,error,locked=false,hole=null){const rows=result.rows.length>0;return {rows,shown:rows||!!error||!!hole||!locked&&(!!result.blockedReason||!!result.reason&&!CLOSED.includes(result.reason))}}
export function deadlineValue(deadline,now=Date.now()){
 const time=Date.parse(deadline?.deadline)
 if(!Number.isFinite(time))return {value:deadline?.state==='no_games'?'—':'?',detail:deadline?.state==='no_games'?'No games':'Deadline unverified'}
 const minutes=Math.max(0,Math.floor((time-now)/60000))
 return {value:time<=now?'Locked':`${Math.floor(minutes/60)}h ${minutes%60}m`,detail:`${new Date(time).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})}${ptHint(time)}`}
}
// One bar pair per date: each side shows its actual once scored, otherwise its projection.
// A live side is pending while its actual is still climbing toward the pregame projection.
export function dayBars(rows=[],forecastRows=[]){
 return (rows||[]).filter(Boolean).map(r=>{const forecast=forecastRows?.find(f=>f.date===r.date),scheduled=r.state==='projected',expected=(scheduled?(forecast?.expected??r.baseline??r.expected??r.average):(r.counting_expected??r.baseline??r.average??r.expected))||[null,null],hatched=[0,1].map(side=>scheduled||!Number.isFinite(r.actual?.[side]));return {date:r.date,state:r.state,projected:hatched.every(Boolean),hatched,values:hatched.map((h,side)=>h?(scheduled?expected[side]:r.projection?.[side])??null:r.actual[side]),expected,projection:scheduled?expected:(r.projection||[null,null]),pending:hatched.map((h,side)=>!h&&r.state==='live'&&r.projection?.[side]>r.actual[side])}})
}
// Cumulative final points, then the saved forecast path. A live day stays on the
// forecast so the projected finish survives until the day closes.
export function scoreRows(performance=[],days=[]){
 const rows=[];let total=[0,0]
 for(const d of performance||[]){if(d.state==='projected'||!pair(d.actual)||d.state==='live'&&days?.some(f=>f.date===d.date))break;total=total.map((v,i)=>v+d.actual[i]);rows.push({date:d.date,state:d.state,ours:total[0],theirs:total[1]})}
 const last=rows.at(-1)?.date??''
 return [...rows,...(days||[]).filter(d=>d.date>last).map(d=>({date:d.date,state:'projected',ours:d.ours,theirs:d.theirs}))]
}
// One package means the same players in and the same players out. Plans, checks and commands from
// other screens attach to a Moves row only on this exact match.
export function samePackage(adds=[],drops=[],addIds=[],dropIds=[]){
 const same=(players,ids)=>players.length===ids.length&&players.every(p=>ids.includes(p.id))
 return same(adds,addIds)&&same(drops,dropIds)
}
// Autopilot's view today is its latest run; an earlier step it has since dropped no longer counts.
export function autopilotStep(runs,today){const run=[...(runs||[])].reverse().find(r=>r.date===today);return run?.step?run:null}
