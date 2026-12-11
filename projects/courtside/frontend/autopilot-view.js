import {creatorLabel} from './pundit-view.js'
// Pure shaping for the private Autopilot tab (/api/autopilot, autopilot-review-v1).
import {weekday} from './analytics-format.js'
import {ptHint} from './ui/state.js'
const finite=v=>Number.isFinite(v)
// Run times read in the viewer's zone; ptDay stays Pacific because run dates and the daily cap are Pacific days.
export const runTime=value=>`${new Date(value).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})}${ptHint(value)}`
export const ptDay=value=>new Date(value).toLocaleDateString('en-CA',{timeZone:'America/Los_Angeles'})
// Status tone names a design token; the CSS maps tone to color.
const TONES={swapped:'success',shadow_swap:'away',hold:'muted',skip:'home',blocked:'home',busy:'home',halted:'danger',error:'danger',no_hold_list:'danger'}
export const tone=status=>TONES[status]||'muted'
export const statusText=status=>({shadow_swap:'would swap',no_hold_list:'no hold list'})[status]||String(status||'?').replaceAll('_',' ')
export function readinessSummary(readiness){const checks=readiness?.checks||[];return {passed:checks.filter(c=>c.ok).length,total:checks.length,ready:!!readiness?.ready,checks}}
// Scale bars to the larger of the best value and the bar, so the bar line always shows.
export function holdRows(bar){
 if(!bar?.players?.length)return null
 const marks=[bar.bar,bar.what_if?.bar,bar.bar_without_pundit].filter(finite),top=Math.max(1,...bar.players.map(p=>p.value).filter(finite),...marks)*1.05,pct=v=>finite(v)?Math.max(0,v)/top*100:0
 const flipped=new Set(bar.what_if?.held||[])
 return {bar:pct(bar.bar),whatIf:bar.what_if&&{...bar.what_if,pct:pct(bar.what_if.bar)},rows:bar.players.map(p=>({...p,pct:pct(p.value),flips:flipped.has(p.id)})),held:bar.players.filter(p=>p.hold).length,droppable:bar.players.filter(p=>!p.hold).length}
}
export function biasSeries(points,minGames=30){
 const rows=(points||[]).filter(p=>finite(p.n))
 if(!rows.length)return null
 const latest=rows.at(-1),top=Math.max(1,...rows.map(p=>p.estimate).filter(finite)),games=Math.max(minGames,...rows.map(p=>p.n))*1.1
 return {rows,latest,top,games,need:minGames,x:i=>rows.length<2?50:i/(rows.length-1)*100}
}
// One series per day of runs, oldest first, so the strip reads left to right.
export function runDays(runs,days=7){
 const byDay=new Map()
 for(const r of runs||[]){if(!byDay.has(r.date))byDay.set(r.date,[]);byDay.get(r.date).push(r)}
 return [...byDay.entries()].sort(([a],[b])=>a<b?-1:1).slice(-days).map(([date,rows])=>({date,rows}))
}
// The latest matchup's saved plans; gain is add-path-v1's expected credited points this matchup.
export function planSeries(plans){
 const rows=(plans||[]).filter(p=>finite(p.gain)),matchup=rows.at(-1)?.matchup
 const shown=rows.filter(p=>p.matchup===matchup)
 if(shown.length<2)return null
 const start=Date.parse(shown[0].captured_at),span=Math.max(1,Date.parse(shown.at(-1).captured_at)-start),top=Math.max(1,...shown.map(p=>p.gain))*1.1
 return {rows:shown,top,x:p=>(Date.parse(p.captured_at)-start)/span*100,y:p=>100-p.gain/top*100,through:shown.at(-1).through,latest:shown.at(-1)}
}
// The flex-slot series holding the plan's best gain; each bar is the gain at that many adds.
export function bestCurve(curve){
 const series=new Map()
 for(const c of curve||[])if(finite(c.gain)){if(!series.has(c.flex_slots))series.set(c.flex_slots,[]);series.get(c.flex_slots).push(c)}
 const best=[...series.values()].sort((a,b)=>Math.max(...b.map(c=>c.gain))-Math.max(...a.map(c=>c.gain)))[0]
 if(!best||best.length<2)return null
 const top=Math.max(1,...best.map(c=>c.gain)),peak=best.reduce((a,b)=>b.gain>a.gain?b:a)
 return {rows:best.sort((a,b)=>a.adds_used-b.adds_used),top,peak}
}
// A settled step counts as right when the add outscored the drop in raw points.
export function hindsightSummary(rows){
 const scored=(rows||[]).filter(r=>finite(r.delta)),settled=scored.filter(r=>r.settled)
 const top=Math.max(1,...scored.map(r=>Math.abs(r.delta)))
 return {rows:rows||[],settled:settled.length,right:settled.filter(r=>r.delta>0).length,net:settled.reduce((s,r)=>s+r.delta,0),top}
}
// Plain-language copy for the owner, built from structured fields. The backend's reason and
// check details are the decision record, so they stay unedited;
// any detail this cannot parse shows verbatim, and pass/fail always comes from the check itself.
const signedInt=v=>`${v>0?'+':v<0?'−':''}${Math.abs(Math.round(v))}`
// Shadow is autopilot's non-live mode: it runs every guard and records the swap it would make, but submits nothing.
export const modeNote=mode=>mode==='shadow'?'decides, submits nothing':null
export const modeText=mode=>modeNote(mode)?`${mode}: ${modeNote(mode)}`:mode
// Risks' one-line autopilot summary in plain words: what it may do, and how many safety checks pass.
// Mode, readiness and FA bias stay one tap away (AutopilotStats in the opened line).
export function autopilotLine(data){
 if(!data)return null
 const r=readinessSummary(data.readiness),mode=data.killed?'killed':data.halt?.halted?'halted':data.mode||'?'
 const what={shadow:'Practice only',live:'Live, one swap a day at most',killed:'Switched off',halted:'Stopped'}[mode]||mode
 return [what,r.total?`${r.passed} of ${r.total} checks pass`:null].filter(Boolean).join(' · ')
}
const acted=run=>run.status==='shadow_swap'||run.status==='swapped'
const startsText=starts=>finite(starts)&&starts?`${signedInt(starts)} start${Math.abs(starts)===1?' that counts':'s that count'}`:null
// Why, without the points: for places whose row already shows them (Risks' step row).
export function stepWhy(run){
 if(!acted(run))return run.reason||''
 const starts=startsText(run.gain?.credited_starts)
 return [run.status==='swapped'?'Submitted.':'Shadow run, nothing submitted.',starts&&`${starts}.`,`${run.step.drop.name} isn't on the keep list.`,
  run.mode==='shadow'&&run.fa_bias?.status!=='ok'&&'Live would block this for now: too little history to correct free-agent projections.'].filter(Boolean).join(' ')
}
export function stepNote(run,through){
 const {step,gain}=run,add=step.add.name,drop=step.drop.name,when=runTime(run.recorded_at)
 if(!acted(run))return `Autopilot ${statusText(run.status)} ${when}: ${add} for ${drop}${run.reason?` · ${run.reason}`:''}`
 const starts=startsText(gain?.credited_starts),points=finite(gain?.step)&&`${starts?`${starts}, about `:'About '}${signedInt(gain.step)} pts through ${through?weekday(through):'matchup end'}${finite(gain.pool_x08_step)?` (${signedInt(gain.pool_x08_step)} if free agents are 20% overrated)`:''}.`
 return [run.status==='swapped'?`Autopilot ${when}: added ${add}, dropped ${drop}.`:`Shadow run ${when}, nothing submitted: would add ${add}, drop ${drop}.`,
  points,`${drop} isn't on the keep list.`,
  run.mode==='shadow'&&run.fa_bias?.status!=='ok'&&'Live would block this for now: too little history to correct free-agent projections.'].filter(Boolean).join(' ')
}
const CHECKS={fa_bias:'Free-agent correction',shadow_runs:'Shadow runs',planner:'Cautious estimate',injury_feed:'Injury feed',hold_list:'Keep list',mode:'Mode',halt:'Stop switch'}
const CHECK_TEXT={
 fa_bias:d=>{let m=d.match(/n=(\d+), dates=(\d+); need (\d+) and (\d+)/);if(m){const [n,dates,games,days]=m.slice(1).map(Number);return `${dates} of ${days} game days (${n} games${n>=games?', enough':` of ${games}`}). Live blocks every swap until then.`}
  m=d.match(/corrected by (-?[\d.]+) pts\/game \(n=(\d+), (\d+) dates\)/);return m&&`free-agent projections lowered ${m[1]} pts/game (${m[2]} games, ${m[3]} days)`},
 shadow_runs:d=>{const m=d.match(/^(\d+) of (\d+) shadow runs over (\d+) of (\d+) Pacific days.*?\)(?:; (.*))?$/);return m&&`${m[1]} of ${m[2]}, over ${m[3]} of ${m[4]} days. A code or settings change restarts the count.${m[5]?` Problems: ${m[5]}.`:''}`},
 planner:d=>{const m=d.match(/evaluated on (\d+) of (\d+) counted runs/);return m&&`free agents cut 20%, checked on ${m[1]} of ${m[2]} shadow runs`},
 injury_feed:d=>{const m=d.match(/^Latest run (\S+) \([^)]*\): injury feed (.+)$/);return m&&(m[2]==='ok'?`read ${runTime(`${m[1]}Z`)}`:`${m[2]} (${runTime(`${m[1]}Z`)})`)},
 hold_list:d=>{const m=d.match(/computed ([\d.]+) h ago (by|not by) the latest run.*under (\d+) h/);return m&&`${m[2]==='by'?'from':'not from'} the latest run, ${m[1]} h old (limit ${m[3]} h)`},
 mode:d=>{const m=d.match(/^Mode (\w+)$/);return m&&modeText(m[1])},
 halt:(d,ok)=>ok?'not tripped':null,
}
export function checkRows(readiness){return readinessSummary(readiness).checks.map(c=>({...c,label:CHECKS[c.name]||c.name.replaceAll('_',' '),text:CHECK_TEXT[c.name]?.(c.detail||'',c.ok)||c.detail}))}
// Eye-test notes on autopilot (eye_test.autopilot): shown beside steps and holds, never read by a decision.
const CALLS={caution:'danger',agrees:'success',quiet:'muted'}
export const callTone=call=>CALLS[call]||'muted'
// Keyed by run and step: the same step proposed twice can carry different calls.
export const eyeKey=(at,add,drop,day)=>`${at}|${add}|${drop}|${day}`
export function eyeSteps(eye){return new Map((eye?.steps||[]).map(s=>[eyeKey(s.recorded_at,s.add_id,s.drop_id,s.effective_date),s]))}
export function eyeMarks(note){if(!note)return '';return `${note.swing>0?'▲':note.swing<0?'▼':''}${note.takes?.length?'“':''}`}
export function eyeTitle(note){if(!note)return '';const parts=[];if(note.swing)parts.push(`Minutes trend ${note.points?.toFixed(1)} vs ${note.baseline?.toFixed(1)} FPTS`);for(const t of note.takes||[])parts.push(`${creatorLabel(t)} ${t.stance} (${t.label})`);return `Eye test · ${parts.join(' · ')}`}
export function eyeRecord(eye){const s=eye?.summary||{};return ['caution','agrees','quiet'].map(call=>({call,...(s[call]||{steps:0,settled:0,add_won:0,mean_delta:null})})).filter(r=>r.steps>0)}
// Runs newest first, consecutive ones with the same decision (status, step and stopping guard) merged with a count.
export function runGroups(runs=[]){
 const out=[],key=r=>`${r.status}:${r.step?.add?.id}:${r.step?.drop?.id}:${r.blocked_by?.name||''}`
 for(const r of [...(runs||[])].reverse()){const last=out.at(-1);if(last&&key(last)===key(r))last.repeats++;else out.push({...r,repeats:1})}
 return out
}
