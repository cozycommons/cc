import React from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {Card,SectionHead,Blocked,Loading,PlayerChip} from './ui'
import {SheetRow} from './ui/Sheet'
import {PlayerButton,PlayerSheetProvider} from './PlayerSheet'
import {weekGrid,weekTotals,moveGroups,longTerm,holdCostRows,availability,pileUp,forwardTest,tradeWatchRows,newsSuggestionRows,limboReminderRows,streamLanes,stepLines,skippedNote,lostStartsView,irTimeline,weekday} from './plan-page.js'
import {swapSkip} from './swap-view.js'
import {clock} from './radar-view.js'
import {todayPlanComparison} from './plan-page.js'
import {rosterChanged,REPLANNING} from './plan-view.js'
import LimboPanel from './LimboPanel'
import {stashView} from './stash-view.js'
const one=n=>Number.isFinite(n)?n.toFixed(1):'—'
const dated=d=>`${weekday(d)} ${d.slice(5)}`
export function Backups({value:v,pathSkipped=false}){
 if(!v?.target)return null
 const rows=(v.rows||[]).filter(r=>r.steps?.length&&!r.steps.some(swapSkip)),max=Math.max(1,...rows.map(r=>Math.abs(r.gain)))
 if(!rows.length&&v.rows?.length)return null
 const rising=v.interest?.label?.startsWith('rising')
 return <details className="cs-plan-skipped"><summary><small className="cs-muted">{pathSkipped?'Saved alternatives':`If ${v.target} is taken`} · {rows.length} backup{rows.length===1?'':'s'}{rising?' · rising interest':''}</small><span className="cs-sheetrow-chev" aria-hidden="true">›</span></summary>
  <small className="cs-muted" title={v.interest_basis}>Same cut and date · free agents only · {v.rival_adds_24h??'?'} rival adds / 24h · interest unproven</small>
  {rows.length>0&&<ul className="cs-plan-moves">{rows.map((r,i)=><li key={r.add_id}><small>{i===0?'Backup 1':'If both gone'}</small><span>+ {r.add} − {r.drop}<small className="cs-muted cs-block">{dated(r.date)} · {r.steps.length} conditional move{r.steps.length===1?'':'s'} · fresh review and yes required{r.truncated?' · search incomplete':''}</small>
   <details><summary><small className="cs-muted">Replacement path</small></summary><ul>{r.steps.map((s,j)=><li key={j}>{dated(s.date)} · + {s.add} − {s.drop}</li>)}</ul></details></span>
   <span className="cs-step-gain"><span className="cs-plan-bar cs-plan-bar--mini"><i className="cs-plan-bar-fill cs-plan-bar-fill--gain" style={{width:`${Math.abs(r.gain)/max*100}%`}}/></span><b>{signed(r.gain)}</b></span></li>)}</ul>}
  {v.reason&&<small className="cs-muted cs-block">{v.reason}</small>}
  {Number.isFinite(v.without_top_target_gain)&&<small className="cs-muted cs-block">Without first future target: {v.without_top_target_gain>=0?'+':''}{one(v.without_top_target_gain)} pts</small>}
  {!Number.isFinite(v.without_top_target_gain)&&v.stress_reason&&<small className="cs-muted cs-block">Future-target stress: {v.stress_reason}</small>}
  <small className="cs-muted cs-block">Whole-path gains vs holding · future availability conditional · not an automatic replacement</small>
 </details>
}
// Next week, one column per day: a cell per starter slot, ours, the plan's and empty. A day with six or more
// empty starts is a stream window. Tap a day for who starts. Under it, the plan's stream lanes share the columns:
// who holds each streamed spot, a dot per start (hollow: a start the dropped player would have made).
function WeekStarts({grid,lanes,windows}){
 return <>
  <div className="cs-plan-grid">{grid.map(d=><details key={d.date} className={`cs-plan-day${d.window?' cs-plan-day--window':''}`}><summary>
   <span className="cs-plan-stack" aria-label={`${d.day}: ${d.ours} ours, ${d.plan} from the plan, ${d.empty} empty`}>{[...Array(d.ours).fill('ours'),...Array(d.plan).fill('plan'),...Array(d.empty).fill('empty')].map((k,i)=><i key={i} className={`cs-plan-cell cs-plan-cell--${k}`}/>)}</span>
   <b>{d.ours+d.plan}</b><small>{d.day}</small></summary>
   <p className="cs-plan-who"><span className="cs-muted">Without moves · {d.starting.length} start{d.empty>0?` · ${d.empty} open`:''}: </span>{d.starting.length?d.starting.map(n=>n.split(' ').filter(w=>!/^(Jr\.|Sr\.|II|III|IV)$/.test(w)).at(-1)).join(', '):'nobody plays'}</p></details>)}</div>
  <p className="cs-plan-legend"><span><i className="cs-plan-cell cs-plan-cell--ours"/>your starts</span>{grid.some(d=>d.plan>0)&&<span><i className="cs-plan-cell cs-plan-cell--plan"/>added by moves</span>}<span><i className="cs-plan-cell cs-plan-cell--empty"/>empty</span>{windows.length>0&&<span><i className="cs-plan-cell cs-plan-window"/>6+ empty</span>}<span>Tap a day: starters without moves</span></p>
  {lanes&&<><h3 className="cs-plan-sub cs-plan-sub--lead">Why these moves</h3>
   <p className="cs-plan-note">Each roster spot the plan streams, held all week versus the plan. Every dot is a start.</p>
   {lanes.lanes.map(l=><div key={l.holder} className="cs-lane" role="group" aria-label={`${l.holder}'s spot: ${l.segments.map(s=>s.name).join(', then ')}; +${Math.round(l.gain)} points`}>
    <div className="cs-lane-head"><small>{l.surname}'s spot</small><b>{l.before} → {l.after} starts</b></div>
    <div className="cs-lane-track"><small className="cs-lane-label">Hold</small><span className="cs-lane-seg cs-lane-seg--ours" style={{gridColumn:'2 / 9'}}>{l.surname}</span>
     {l.hold.map((m,i)=>m&&<i key={i} className="cs-lane-dot cs-lane-dot--ours" style={{gridColumn:i+2}}/>)}</div>
    <div className="cs-lane-track"><small className="cs-lane-label">Plan</small>{l.segments.map(s=><span key={`${s.id}-${s.from}`} className={`cs-lane-seg cs-lane-seg--${s.kind}`} style={{gridColumn:`${s.from+2} / ${s.to+2}`}} title={s.name}>{s.surname}</span>)}
     {l.marks.map((m,i)=>m&&<i key={i} className={`cs-lane-dot cs-lane-dot--${m}`} style={{gridColumn:i+2}}/>)}</div>
   </div>)}
   <div className="cs-lane-days" aria-hidden="true"><span/>{lanes.days.map((d,i)=><small key={i}>{d}</small>)}</div>
   <p className="cs-plan-legend"><span><i className="cs-lane-dot cs-lane-dot--ours"/>his start</span><span><i className="cs-lane-dot cs-lane-dot--gain"/>start from an add</span></p></>}
 </>
}
function Week({data}){
 const grid=weekGrid(data),t=weekTotals(grid),plan=data.plan||{},steps=stepLines(data),rejected=steps.filter(s=>s.skip),eligible=steps.filter(s=>!s.skip),skipped=skippedNote(plan)
 return <Card className="cs-plan-week"><SectionHead title="Next week" detail={data.week?`${dated(data.week.from)} – ${dated(data.week.through)}`:null}/>
  {!rejected.length&&<div className="cs-plan-stats"><span><small>Starts</small><b>{t.starts+t.plan} of {t.slots}</b>{t.plan>0&&<small>+{t.plan} from moves</small>}</span><span><small>Pts vs holding</small><b>{plan.status==='blocked'?'Blocked':Number.isFinite(plan.gain)?`+${Math.round(plan.gain)} pts`:'—'}</b></span><span><small>Adds</small><b>{plan.budget?`${plan.steps?.length||0} of ${plan.budget.cap}`:'—'}</b></span></div>}
  {plan.status==='blocked'&&<p className="cs-plan-note"><Blocked reason={plan.blocked_reason}/> The planner waits until this clears; the grid is today's roster.</p>}
  {eligible.length>0&&<><h3 className="cs-plan-sub cs-plan-sub--row"><span>Moves, in order</span><span>pts per step</span></h3><ul className="cs-steps">{eligible.map(r=><li key={r.key} title={r.why||undefined}>
   <small>{r.when}</small><span><b className="cs-step-add">+ {r.add}</b><span className="cs-step-drop">− {r.drop}</span>
    {r.flags.length>0&&<span className="cs-step-flags">{r.flags.map(c=><span key={c.label} className={`cs-chip cs-tone--${c.tone}`} title={c.title}>{c.label}</span>)}</span>}
    {r.note&&<details className="cs-claim-note"><summary><small className="cs-muted">If the claim fails</small><span className="cs-sheetrow-chev" aria-hidden="true">›</span></summary><small className="cs-muted">{r.note}</small></details>}</span>
   <span className="cs-step-gain"><span className="cs-plan-bar cs-plan-bar--mini"><i className="cs-plan-bar-fill cs-plan-bar-fill--gain" style={{width:`${r.fill*100}%`}}/></span><b>{r.gain}</b></span></li>)}</ul></>}
  {rejected.length>0&&<SkippedSwaps steps={rejected} all={!eligible.length}/>}
  {skipped&&<details className="cs-plan-skipped"><summary><small className="cs-muted">{skipped.rows.length} hot free agent{skipped.rows.length===1?'':'s'} left out as fragile</small><span className="cs-sheetrow-chev" aria-hidden="true">›</span></summary><ul>{skipped.rows.map(r=><li key={r.name}><b>{r.name}</b><small className="cs-muted">{r.reason}</small></li>)}</ul></details>}
  <Backups value={plan.backups} pathSkipped={!!rejected.length}/>
  {grid.length>0&&<SheetRow title="Starts by day" detail={rejected.length?"Without moves · saved path has skipped steps":"Open slots and starts gained by each move"}>
   <WeekStarts grid={grid} lanes={rejected.length?null:streamLanes(data)} windows={t.windows}/>
  </SheetRow>}
  {eligible.length>0&&<small className="cs-muted cs-block" title={plan.label||undefined}>Unproven plan · each add needs your yes</small>}
 </Card>
}
// This week: what is left of it. Usually one line on a Sunday; a step or an at-risk starter when there is one.
function SkippedSwaps({steps,all}){
 if(!steps.length)return null
 return <details className="cs-plan-skipped"><summary><small>{all?'No move passes our checks · ':''}{steps.length} skipped</small><span className="cs-sheetrow-chev" aria-hidden="true">›</span></summary>
  <ul>{steps.map((s,i)=><li key={i}><b>{s.add} for {s.drop}</b><small className="cs-muted">{s.skip}</small></li>)}</ul>
 </details>
}
function ThisWeek({data,radar}){
 const tw=data.this_week,holds=holdCostRows(data),comparison=todayPlanComparison(data,radar)
 const risk=(data.rest_risk?.rows||[]).filter(r=>Number.isFinite(r.p_sit)&&r.date===tw?.from&&r.p_sit>=0.2)
 const reviewed=(tw?.steps||[]).map(s=>({...s,skip:swapSkip(s)})),steps=reviewed.filter(s=>!s.skip),rejected=reviewed.filter(s=>s.skip)
 if(!tw)return null
 return <Card className="cs-plan-now"><SectionHead title="This week" detail={tw.from===tw.through?`ends ${dated(tw.through)}`:`${dated(tw.from)} – ${dated(tw.through)}`}/>
  <small className="cs-muted cs-block" title={data.as_of}>Plan capture {clock(data.as_of)}</small>
  {comparison&&<small className="cs-muted cs-block" title={comparison.homeAt}>Home uses the saved Radar plan from {clock(comparison.homeAt)}{comparison.home? ` (${comparison.home.add.name} for ${comparison.home.drop.name})`:' (no swap)'}. {comparison.sameCapture?'Plan reprices that capture with updated inputs.':'Plan uses a different capture and reprices it.'}</small>}
  {steps.length?<ul className="cs-plan-moves">{steps.map(r=><li key={`${r.date}:${r.add_id}:${r.drop_id}`}><small>{dated(r.date)}</small><span>Add {r.add}, drop {r.drop} {r.conditional&&<span className="cs-chip">if still there</span>}</span><b>{signed(r.gain)} pts</b></li>)}</ul>
    :!rejected.length&&<p className="cs-plan-note cs-plan-note--flush">{tw.blocked_reason==='No adds remaining.'?'No adds left: nothing more to do this week.':tw.blocked_reason||'No move left this week.'}</p>}
  <SkippedSwaps steps={rejected} all={!steps.length}/>
  <Backups value={tw.backups} pathSkipped={!!rejected.length}/>
  {risk.length>0&&<p className="cs-plan-note cs-plan-note--flush" title="rest-risk-v2">Might sit tonight (unproven): {risk.map(r=>`${r.name} ${Math.round(r.p_sit*100)}%`).join(', ')}</p>}
  {holds.length>0&&<SheetRow title="Cost of holding" detail="This week's points if a held player were released">
   <ul className="cs-plan-note">{holds.map(r=><li key={r.key}>{r.text}</li>)}</ul>
  </SheetRow>}
 </Card>
}
function IrMoves({data}){const g=moveGroups(data).find(x=>x.title==='IR')
 if(!g?.rows.length)return null
 return <Card><SectionHead title="IR moves" detail={g.rows.every(r=>r.skip)?'None passes our checks':'Each needs your yes'}/><ul className="cs-plan-moves">{g.rows.map(r=><li key={r.key}><small>{r.when}</small><span>{r.text} {r.skip?<><span className="cs-chip">Skip</span><small className="cs-muted cs-block">{r.skip}</small></>:<><span className="cs-chip">{r.chip}</span><LeadGuard row={r}/></>}</span><b>{r.value}</b></li>)}</ul></Card>}
function LeadGuard({row,chipOnly}){
 const g=row.lead_guard,s=row.safe_from
 if(!g)return null
 const delta=g.chance_delta_pp
 return <span className="cs-lead-guard" title={`lead-guard-v1 · unproven · ${g.verdict}`}>
  <span className="cs-chip" title={s?.drop?`drop ${s.drop.name}`:g.verdict}>{s?`odds safe from ${new Date(`${s.date}T12:00:00Z`).toLocaleDateString('en-US',{weekday:'short',timeZone:'UTC'})}`:g.verdict==='ok'?'Odds check passed':g.verdict}</span>
  {!chipOnly&&Number.isFinite(delta)&&<svg width="64" height="12" viewBox="0 0 64 12" aria-label={`${delta.toFixed(1)} pp`}><line x1="32" x2="32" y1="0" y2="12"/><rect x={delta<0?32-Math.min(31,Math.abs(delta)*6):32} y="3" width={Math.min(31,Math.abs(delta)*6)} height="6" data-loss={delta<0}/></svg>}
 </span>
}

// Long term: how the roster is built, then who could join it. Per-game bars share one scale; pickup bars
// show rest-of-season points (value x games from when they can play).
function Bar({value,min,max,bar}){const x=n=>`${Math.max(0,Math.min(100,(n-min)/(max-min)*100))}%`
 return <span className="cs-plan-bar">{Number.isFinite(bar)&&<i className="cs-plan-bar-hold" style={{left:x(bar)}}/>}<i className="cs-plan-bar-fill" style={{width:x(value)}}/></span>}
const signed=n=>`${n>=0?'+':''}${one(n)}`
function Shape({v}){
 const cells=[...v.core.map(p=>['core',p]),...v.stream.map(p=>['stream',p]),...v.ir.map(p=>[p.healthy?'ir-wasted':'ir',p])]
 return <><div className="cs-plan-shape" aria-label={`${v.core.length} core, ${v.stream.length} stream spots, ${v.ir.length} IR`}>{cells.map(([k,p])=><i key={p.id} className={`cs-plan-shape-cell cs-plan-shape--${k}`} title={p.name}/>)}</div>
  <p className="cs-plan-legend"><span><i className="cs-plan-shape-cell cs-plan-shape--core"/>core {v.core.length}</span><span><i className="cs-plan-shape-cell cs-plan-shape--stream"/>stream {v.stream.length}{v.stream.length?`: ${v.stream.map(p=>v.surname(p.name)).join(', ')}`:''}</span>
   {v.ir.map(p=><span key={p.id}><i className={`cs-plan-shape-cell cs-plan-shape--${p.healthy?'ir-wasted':'ir'}`}/>IR: {v.surname(p.name)}{p.note}</span>)}</p></>
}
// Availability (games-missed-v2.1, unproven): how often he usually plays; the tick is the league's rate.
function Plays({p}){const a=availability(p)
 return a&&<small className="cs-plan-plays" title={a.title}><span className="cs-plan-bar cs-plan-bar--mini">{a.league!=null&&<i className="cs-plan-bar-hold" style={{left:`${a.league*100}%`}}/>}<i className="cs-plan-bar-fill" style={{width:`${a.share*100}%`}}/></span>{a.text}</small>}
// Pile-up: two or more of the core mostly out of a two-week window, independent absences assumed.
function PileUp({data}){const v=pileUp(data)
 if(!v)return null
 return <><h3 className="cs-plan-sub">Injury pile-up risk</h3>
  <small className="cs-muted cs-block" title={`${v.names.join(', ')} · independent absences assumed · ${v.floor} · unproven`}>Chance 2+ of your top {v.top} miss most of a two-week stretch</small>
  <ul className="cs-plan-pile">{(v.same?[{...v.rows[0],label:'Any 2 weeks'}]:v.rows).map(r=><li key={r.label}><small>{r.label}</small><span className="cs-plan-bar"><i className="cs-plan-bar-fill cs-plan-bar-fill--risk" style={{width:`${r.p*100}%`}}/></span><b>{r.pct}</b></li>)}</ul></>
}
// Durability forward test: interval of v2.1 − horizon-v1 Brier around zero (left of the line = v2.1 better).
function ForwardTest({data}){const v=forwardTest(data)
 if(!v)return null
 const x=n=>`${50+n/v.scale*50}%`
 return <details className="cs-plan-skipped"><summary><small className="cs-muted">Durability model check · {v.status}</small><span className="cs-sheetrow-chev" aria-hidden="true">›</span></summary>
  <small className="cs-muted cs-block">Needs {v.need}; {v.frozen} freeze days so far. Left of the line = the durability model beats the flat rate.</small>
  <ul className="cs-plan-pile">{v.rows.map(r=><li key={r.label}><small>{r.label} · {r.games} g</small><span className="cs-plan-bar"><i className="cs-plan-bar-hold" style={{left:'50%'}}/>{Number.isFinite(r.gap)&&<i className="cs-plan-bar-fill" style={{left:x(r.lo),width:`calc(${x(r.hi)} - ${x(r.lo)})`}}/>}</span><b>{Number.isFinite(r.gap)?(r.gap>0?'+':'')+r.gap.toFixed(3):'—'}</b></li>)}</ul>
 </details>
}
const FLAG={'guarded hold':'guarded','pin: hold':'pinned',IR:'in IR',OUT:'out',DAY_TO_DAY:'day-to-day',SUSPENSION:'suspended'}
const flagText=p=>[...new Set((p.flags||[]).map(f=>FLAG[f]).filter(Boolean))].join(' · ')+(p.back&&(p.flags||[]).includes('OUT')?` · back ${p.back.slice(5)}`:'')
function RosterShape({data,roster:v}){
 return <Card><SectionHead title="Roster" detail={`Points per game · line = hold bar ${one(v.bar)}`}/>
  <Shape v={v}/>
  <ul className="cs-plan-rows">{v.ours.map(p=><li key={p.id}><PlayerButton player={p}><PlayerChip player={p} bare/></PlayerButton><span className="cs-plan-name"><b>{p.name}</b>{flagText(p)&&<small>{flagText(p)}</small>}<Plays p={p}/></span><Bar value={p.value} min={v.min} max={v.max} bar={v.bar}/><b className="cs-plan-value">{one(p.value)}</b></li>)}</ul>
  <small className="cs-muted cs-block">Small bar: share of his team's games he played in past seasons, tick = league · unproven</small>
  <PileUp data={data}/>
 </Card>
}
function PickUps({roster:v}){
 // The usual "safe from" day goes in the legend once; a row shows its chip only when its day differs.
 const days=v.now.map(p=>p.safe_from?.date).filter(Boolean),common=days.sort((a,b)=>days.filter(d=>d===b).length-days.filter(d=>d===a).length)[0]||null
 const vs=p=>Number.isFinite(p.vs)&&v.weakest?<> · <span className="cs-nowrap">{signed(p.vs)}/g vs {v.surname(v.weakest.name)}</span></>:''
 const row=(p,extra)=><li key={p.id}><PlayerButton player={p}><PlayerChip player={p} bare/></PlayerButton><span className="cs-plan-name"><b>{p.name}</b>{extra}{p.had&&<span className="cs-chip cs-tone--danger" title="Our own drop this season: check why before re-adding">{p.had}</span>}{p.safe_from?.date!==common&&<LeadGuard row={p} chipOnly/>}</span><Bar value={p.points} min={0} max={v.pointsMax}/><b className="cs-plan-value">{Math.round(p.points)}<small> pts</small></b></li>
 return <Card><SectionHead title="Best pickups" detail="Bar = points the rest of the season"/>
  {common&&<small className="cs-muted cs-block cs-plan-gap"><span className="cs-chip">odds safe from {weekday(common)}</span> first day these swaps won't lower this week's win chance; rows that differ say so</small>}
  <ul className="cs-plan-rows">{v.now.map(p=>row(p,<small>{p.state} · {p.games} games{vs(p)}</small>))}</ul>
  {v.skippedPickups.length>0&&<details className="cs-plan-skipped"><summary><small>Skip · {v.skippedPickups.length} saved {v.skippedPickups.length===1?'pickup':'pickups'}</small></summary>
   <ul>{v.skippedPickups.map(p=><li key={p.id}><b>{p.name}</b><small className="cs-muted">{p.skip}</small></li>)}</ul>
  </details>}
 </Card>
}
function WireWatch({roster:v}){
 const w=v.wire
 const row=r=><li key={r.id}><PlayerButton player={r}><PlayerChip player={r} bare/></PlayerButton><span className="cs-plan-name"><b>{r.name}</b><small>{r.detail}</small></span><Bar value={r.value} min={v.min} max={v.max} bar={w.weakest?.value}/><b className="cs-plan-value">{signed(r.vs)}</b></li>
 return <Card><SectionHead title="Rivals' drop candidates" detail={w.weakest?`Grab if dropped · pts/game above ${v.surname(w.weakest.name)}`:null}/>
  {w.blocked?<Blocked reason={w.blocked}/>:w.rows.length?<ul className="cs-plan-rows">{w.rows.map(row)}</ul>:<Blocked reason="Nobody on a rival's bottom three beats our weakest"/>}
  <small className="cs-muted cs-block" title={w.score}>Bar = his points per game · line = {w.weakest?v.surname(w.weakest.name):'our weakest'} · unproven</small>
 </Card>
}
// Trade watch: owner-watched packages until the target is back on normal minutes (bar vs the 90% line).
function TradeWatch({watch:v}){
 return <Card><SectionHead title="Trade watch" detail="Bar = his minutes since return · line = 90% of before"/>
  <ul className="cs-plan-pile cs-stash-pile">{v.rows.map(r=><li key={r.key}><small><b>{r.label}</b> · {r.partner} <span className={`cs-chip cs-tone--${r.tone}`}>{r.status}</span><br/>{r.back} · {r.reason}{r.verdict&&<><br/>{r.verdict}</>}</small>
   <span className="cs-plan-bar" aria-label={`minutes ${r.pct} of before`}><i className="cs-plan-bar-hold" style={{left:`${v.line*100}%`}}/><i className="cs-plan-bar-fill" style={{width:`${r.fill*100}%`}}/></span><b>{r.pct}</b></li>)}</ul>
 </Card>}
// News watch: the owner may tell the planners a player's return is unknown; a suggestion, never applied here.
function NewsSuggestions({data}){const rows=newsSuggestionRows(data)
 if(!rows)return null
 return <Card><SectionHead title="No timeline?" detail="News says longer than ESPN · your call"/>
  <ul className="cs-plan-pile">{rows.map(r=><li key={r.key}><small><b>{r.name}</b> <span className="cs-chip cs-tone--danger">news: {r.label}</span> · {r.espn}<br/><code>{r.command}</code></small></li>)}</ul>
 </Card>}
// Limbo events: an owner override ending tomorrow while news still says away, or a team change under one.
function LimboReminders({data}){const rows=limboReminderRows(data)
 if(!rows)return null
 return <Card><SectionHead title="Override check" detail="Your call"/>
  <ul className="cs-plan-pile">{rows.map(r=><li key={r.key}><small><b>{r.name}</b> · override until {r.until}<br/>{r.text}{r.command&&<><br/><code>{r.command}</code></>}</small></li>)}</ul>
 </Card>}
// limbo-v1: our players away with no timeline; one curve here, the rest behind Why.
function Limbo({data}){const rows=data.limbo||[]
 if(!rows.length)return null
 return <Card><SectionHead title="Away, no timeline" detail="Hold or move on · unproven"/>{rows.map(l=><LimboPanel key={l.name} limbo={l} lead/>)}</Card>}
// stash-board-v1: injured or away players worth a spot, from the newest daily freeze. Display only.
// Bar: his expected points the rest of the season if we hold him; line: a streamer in that roster spot.
function StashBoard({data,roster:lt,stash:v}){const tl=irTimeline(data)
 const worth=v.lanes.flatMap(l=>l.rows).filter(r=>r.clears)
 // Who holds our IR slot decides what a stash costs: while it is taken, a stash takes a bench spot.
 const held=(lt?.ir||[])[0],ir=!lt?null:!held?'IR slot open: a stash costs no bench spot until he returns.'
  :held.healthy?`IR: ${held.name}, healthy. Free it before stashing.`:`IR: ${held.name}${held.back?` until ${new Date(`${held.back}T12:00:00Z`).toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'})}`:''}. Until then a stash takes a bench spot.`
 const lanes=v.lanes.filter(l=>l.rows.length)
 return <Card><SectionHead title="Injured players worth a spot?" detail={worth.length?`Yes: ${worth.map(r=>`${r.name.split(' ').at(-1)} ${r.edge}`).join(', ')}`:'None beats a streamer today'}/>
  {ir&&!tl&&<p className="cs-plan-note">{ir}</p>}
  {tl&&<h3 className="cs-plan-sub">Possible IR timing</h3>}
  {tl&&<div className="cs-irtl" role="img" aria-label={`IR frees ${tl.holder.label}; ${tl.rows.map(r=>`${r.full} back ${r.label}`).join(', ')}`}>
   {tl.rows.map(r=><div key={r.full} className="cs-irtl-row"><small>{r.name}</small><span className="cs-irtl-track"><i className={`cs-irtl-out${r.fits?' cs-irtl-out--fits':''}`} style={{width:`${r.w*100}%`}}/><i className="cs-irtl-line" style={{left:`${tl.holder.at*100}%`}}/></span><small>{r.label}</small></div>)}
   <div className="cs-irtl-row"><span/><span className="cs-irtl-mark"><small style={{left:`${tl.holder.at*100}%`}}>{tl.holder.name} {tl.holder.label}?</small></span><span/></div>
   <small className="cs-muted cs-block">Bar = out until (ESPN). Until {tl.holder.name} is back a stash takes a bench spot; past the dashed line he could sit in IR.</small>
  </div>}
  <h3 className="cs-plan-sub">Value vs a bench spot <small>· rest of season · unproven</small></h3>
  <p className="cs-plan-legend cs-plan-legend--top"><span><i className="cs-plan-cell cs-legend-range"/>his points if held</span><span><i className="cs-legend-line"/>a streamer in that spot</span></p>
  {lanes.map(l=><div key={l.key}><h3 className="cs-plan-sub">{l.title} <small>· {l.detail}</small></h3>
   <ul className="cs-plan-pile cs-stash-pile">{l.rows.map(r=><li key={r.key}>
    <small><b>{r.name}</b>{r.where!=='free agent'&&` · ${r.where}`}<br/>{r.reported&&<span className="cs-nowrap">{r.reported}</span>}{r.perGame&&<> · <span className="cs-nowrap">{r.perGame}</span></>}{r.basis==='return curve'&&<> · {r.back}</>}{r.basis==='return curve'&&<span className="cs-muted"> · priced on the return curve</span>}</small>
    {r.noCurve?<small className="cs-muted cs-stash-nocurve">unknown: no return date</small>:<span className="cs-plan-bar" aria-label={`${r.name}: ${r.edge} points against a streamer`}><i className="cs-plan-bar-fill" style={{width:`${r.h*100}%`}}/><i className="cs-plan-bar-hold" style={{left:`${r.c*100}%`}}/></span>}
    <b className={r.clears?'cs-up':'cs-muted'} title="points against a streamer">{r.edge}<small> pts</small></b>
    {r.ir&&<small className="cs-stash-ir">Using the IR slot: <b className={r.ir.clears?'cs-up':undefined}>{r.ir.now}</b> if added now{r.ir.wait&&<> · <b className={r.ir.clears?'cs-up':undefined}>{r.ir.wait}</b> if added {r.ir.opens}, when IR opens</>}</small>}</li>)}</ul></div>)}
  {!lanes.length&&<Blocked reason="Nobody injured is worth a spot today"/>}
  {v.watches.length>0&&<small className="cs-block">Drop watches: {v.watches.join(' · ')}</small>}
  {v.leftWire.length>0&&<small className="cs-block cs-muted">Off the wire since this morning: {v.leftWire.join(' · ')}</small>}
 </Card>}
// lost-starts-v2 (owner 2026-11-13: operations are the edge): the season's points left on the table, by cause,
// then each day's empty starts. Caveats wait behind one row.
function LostStarts({record:v}){
 if(!v)return null
 return <Card><SectionHead title="Points left on the table" detail={v.from?`${v.from} – ${v.through}`:null}/>
  <div className="cs-lost-head"><b>≈{v.total.toLocaleString()} pts</b><small>this season, at ESPN projections</small></div>
  <div className="cs-lost-stack" role="img" aria-label={v.parts.map(p=>`${p.label} ${p.pts}`).join(', ')}>{v.parts.map(p=>p.share>0&&<i key={p.key} className={`cs-lost--${p.key}`} style={{flex:p.share}}/>)}</div>
  <ul className="cs-lost-legend">{v.parts.map(p=><li key={p.key}><i className={`cs-lost--${p.key}`}/><span>{p.label}</span><b>{p.pts}</b></li>)}</ul>
  <h3 className="cs-plan-sub">Empty starts by day <small>· tallest {v.top}</small></h3>
  <div className="cs-lost-days" role="img" aria-label="Empty starts per day">{v.days.map(d=><span key={d.date} title={d.title}><i className={`cs-lost--${d.kind}`} style={{height:`${Math.max(d.n?8:0,d.h*100)}%`}}/></span>)}</div>
  <div className="cs-lost-axis"><small>{v.from}</small><small>{v.through}</small></div>
  <p className="cs-plan-legend"><span><i className="cs-plan-cell cs-lost--fillable"/>adds left</span><span><i className="cs-plan-cell cs-lost--stuck"/>none left</span><span><i className="cs-plan-cell cs-lost--unknown"/>unknown</span></p>
  <details className="cs-plan-skipped"><summary><small className="cs-muted">How this is counted</small><span className="cs-sheetrow-chev" aria-hidden="true">›</span></summary>
   <small className="cs-muted cs-block">Empty starts are priced at the best saved free agent's ESPN projection that day. "An add was left" counts only the best starts the matchup's remaining adds could have covered: a rough upper bound. {v.unpriced} empty starts had no saved pool and are not counted.</small></details>
 </Card>
}
export default function Plan(){const {data,error}=useAnalyticsFeed('/api/plan'),sync=useAnalyticsFeed('/api/roster-sync').data,radar=useAnalyticsFeed('/api/radar').data
 if(!data)return error?<Blocked reason={error}/>:<Loading/>
 if(data.blocked_reason)return <Blocked reason={data.blocked_reason}/>
 if(rosterChanged(data.roster_ids,sync?.roster_ids))return <Blocked reason={REPLANNING}/>
 const roster=longTerm(data),stash=stashView(data.stash),tradeWatch=tradeWatchRows(data)
 const returnTimelines=Boolean(newsSuggestionRows(data)||limboReminderRows(data)||data.limbo?.length)
 const lost=lostStartsView(data),durability=forwardTest(data)?.rows.some(r=>Number.isFinite(r.gap))
 return <PlayerSheetProvider>
  <ThisWeek data={data} radar={radar}/><Week data={data}/><IrMoves data={data}/>
  {returnTimelines&&<Card>
   <SheetRow title="Return timelines" detail="Players away and overrides to review"><NewsSuggestions data={data}/><LimboReminders data={data}/><Limbo data={data}/></SheetRow>
  </Card>}
  {(roster||stash||tradeWatch)&&<Card><SectionHead title="Roster watch" detail="Any move needs your yes"/>
   {roster&&<SheetRow title="Core, stream spots and IR" detail="Hold bar, player values and injury risk"><RosterShape data={data} roster={roster}/></SheetRow>}
   {(roster?.now.length>0||roster?.skippedPickups.length>0)&&<SheetRow title="Free agents" detail="Season value and safe swap dates"><PickUps roster={roster}/></SheetRow>}
   {stash&&<SheetRow title="Injured players worth a spot?" detail="IR timing and value against a streamer"><StashBoard data={data} roster={roster} stash={stash}/></SheetRow>}
   {roster?.wire&&<SheetRow title="Rivals' drop candidates" detail="Who would improve our weakest spot"><WireWatch roster={roster}/></SheetRow>}
   {tradeWatch&&<SheetRow title="Trade watch" detail="Minutes since return for watched targets"><TradeWatch watch={tradeWatch}/></SheetRow>}
  </Card>}
  {(lost||durability)&&<Card><SheetRow title="Season record" detail={[lost&&"Missed starts",durability&&"durability model check"].filter(Boolean).join(" · ")}>
   <LostStarts record={lost}/>{durability&&<Card><ForwardTest data={data}/></Card>}
  </SheetRow></Card>}
 </PlayerSheetProvider>}
