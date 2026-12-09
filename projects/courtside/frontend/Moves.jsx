import React from 'react'
import {useAnalyticsFeed} from './useAnalyticsFeed'
import {Card,SectionHead,PlayerChip,Blocked,Loading,number} from './ui'
import MoveEvidence from './MoveEvidence'
import {PlayerButton} from './PlayerSheet'
import {signedFantasy,weekday,surnames,matchupName} from './analytics-format.js'
import {streamRows,samePackage,autopilotStep,CLOSED,streamSection,emptyStart,fillsEmptyStart,formLine,snipeLine} from './home-view.js'
import {roleDetail,healthDetail} from './roster-view.js'
import {pickupRole,blunderRows} from './radar-view.js'
import {statusText,runTime,ptDay,stepNote} from './autopilot-view.js'
import StepActions from './StepActions'
import {TradeMoves,TradeSearch} from './Trades'
import {HoldBar} from './Autopilot'
import {FreeAgents,SwapWeek} from './Roster'
import {RecentDrops,WaiverList,pairedCheck,CopyPlan} from './Blunders'
import {useClock} from './Activity'
import {addsValue} from './radar-view.js'
import {deadlineValue} from './home-view.js'
import {SheetRow} from './ui/Sheet'
import {rowId} from './player-verdict.js'
import {rosterChanged,REPLANNING} from './plan-view.js'
import {OutThere,Ways} from './MoveStory'
import {NeedMark,WhatIfBars} from './WhatIf'
import {needFor,swapFor} from './whatif-view.js'
// Notes other screens hold about this row. A recent drop of an add always shows its provenance; its
// one-for-one check and claim plan, and autopilot's step and its ESPN action, attach only to the row that is
// exactly that swap, so a pair row never carries a singleton plan. The plan drops the assessed
// player, or our weakest-slot player when the one-for-one check never ran; the feed names it only.
function streamNotes(adds,drops,data,runs,now){
 const view=blunderRows(data,now),byId=new Map(view.rows.map(r=>[r.player.id,r])),planDrop=r=>r.assessment?.drop??view.worst?.name
 const dropped=adds.map(p=>byId.get(p.id)).filter(Boolean),exact=r=>drops.length===1&&!!planDrop(r)&&drops[0].name===planDrop(r)&&samePackage(adds,drops,[r.player.id],[drops[0].id])
 const run=autopilotStep(runs,data?.date),step=run&&samePackage(adds,drops,[run.step.add.id],[run.step.drop.id])?run:null
 return {plans:dropped.filter(r=>exact(r)&&r.claim_plan),run:step?.status==='shadow_swap'?step:null,
  notes:[...dropped.map(r=>`${r.player.name} dropped by ${r.dropped_by} ${r.since}${exact(r)?` · ${pairedCheck(r.assessment)}`:''}`),step&&stepNote(step,data?.pickup_assessment?.matchup_through||data?.add_plan?.matchup_through)]}
}
// One stream swap: who leaves, who comes in, points through the matchup end and the win-chance change.
// Expands in place to its evidence; every row names its own drops, so a row read alone is complete.
// form: /api/free-agent-form, form-v1 rows and numbers plus snipe risk; display only.
function StreamRow({c,data,now,eye,runs,sim,hole,shadow,form}){
 const adds=c.adds||[c.add],drops=c.drops||[c.drop],points=shadow?c.matchup_gain:c.assessment?.points_delta,notes=streamNotes(adds,drops,data,runs,now),pp=c.assessment?.chance_delta_pp
 return <><small className="cs-mv-group" title={drops.map(p=>p.name).join(' + ')}>Drop {surnames(drops,(data?.roster_review||[]).map(p=>p.name))}{drops.map(p=><NeedMark key={p.id} need={needFor(data,p)}/>)}, add</small><details className="cs-mv" id={rowId.stream(adds,drops)}><summary>
 <span className="cs-mv-what cs-swap">{fillsEmptyStart(hole,adds,drops)&&<small className="cs-empty-start-fill">Fills today's empty start</small>}{c.form&&<small title={form.basis}>form-v1, unproven</small>}<span className="cs-mv-adds">{adds.map(p=>{const role=pickupRole(p),f=formLine(p,form),snipe=snipeLine(p,form?.snipe);return <span key={p.id} className="cs-pickup-player" title={role.title}><PlayerButton player={p}><PlayerChip player={p}/></PlayerButton>{role.flag&&<span className="cs-chip cs-role-flag" title={role.title}>{role.flag}</span>}{snipe?.chip&&<span className="cs-chip" title={snipe.detail}>{snipe.chip}</span>}{f&&<span className="cs-role-copy" title={f.detail}>{f.text}</span>}</span>})}</span></span>
 <b title={Number.isFinite(points)?'Extra points this matchup':'Points not captured'}>{Number.isFinite(points)?signedFantasy(points):'—'}</b>
 <span className="cs-mv-alt">{c.form?<span className="cs-muted" title={c.assessment.blocked_reason}>—</span>:Number.isFinite(pp)?<span title={`Win-chance change, percentage points (${matchupName(c.assessment.forecast_version)})`}>{signedFantasy(pp)}%</span>:<span className="cs-blocked-label" title={c.assessment?.blocked_reason||'Matchup assessment not captured'}>Blocked</span>}</span></summary>
 <div className="cs-reveal"><SwapWeek sim={sim} adds={adds} drops={drops} today={data?.date}/>{shadow?<><b>This matchup {signedFantasy(c.matchup_gain)} pts · Later {signedFantasy(c.after_matchup_gain)} pts</b><span title={data.pickup_assessment.depth_basis}>Depth Δ {signedFantasy(c.depth_change)} pts · Roster depth {number(c.depth_value)} pts</span><span>Δ win {Number.isFinite(pp)?`${signedFantasy(pp)} pp · matchup v2`:c.assessment?.blocked_reason||'Unavailable'}</span><span>{c.acquisitions} of {data.pickup_assessment.remaining_acquisitions} remaining adds · Unused adds expire this matchup</span><small className="cs-muted">{[data.pickup_assessment.label,'schedule-swap-v2 shadow'].filter(Boolean).join(' · ')}</small></>:<><b>{Number.isFinite(c.assessment?.points_delta)?`${signedFantasy(c.assessment.points_delta)} pts`:'Points blocked'} · {c.tier}</b><span>{c.decision_reason}</span></>}
 {adds.map(p=>{const role=pickupRole(p);return <React.Fragment key={p.id}><span>{healthDetail({...p,health:p.health_context?.status||p.injury})}</span><span title={role.title}>{p.name} · {role.label}</span>{p.injury_opening?.length>0&&<span>{roleDetail(p)}</span>}</React.Fragment>})}
 {[...adds,...drops].map(p=>formLine(p,form)).filter(Boolean).map(f=><span key={f.detail}>{f.detail}</span>)}{adds.map(p=>snipeLine(p,form?.snipe)).filter(Boolean).map(s=><span key={s.detail}>{s.detail}</span>)}
 {Number.isFinite(c.form_gain)&&<span title={form.basis}>form-v1 {signedFantasy(c.form_gain)} pts this matchup · unproven</span>}
 <small className="cs-muted">{c.form?'form-v1, unproven: flagged free agents on recent form, everyone else on the ESPN projection':'Role evidence only · No projection boost'}</small>
 {adds.length===1&&drops.length===1&&<WhatIfBars whatif={swapFor(data,adds[0],drops[0])}/>}
 <MoveEvidence gain={adds} lose={drops} eye={eye} notes={notes.notes}/>{notes.plans.map(r=><CopyPlan key={r.player.id} text={r.claim_plan}/>)}
 </div></details>{notes.run&&<StepActions step={notes.run.step} radar={data} since={Date.parse(notes.run.recorded_at)||0} now={now}/>}</>
}
const swapKey=c=>`${(c.adds||[c.add]).map(p=>p.id).join('-')}:${(c.drops||[c.drop]).map(p=>p.id).join('-')}`
// Today's empty start (out_starter.py): the one stream note the story keeps in view.
export const EmptyStart=({hole})=>hole?<p className="cs-empty-start"><b>{hole.text}</b> {hole.fill}{hole.command&&<> Preview, then add --apply after your yes: <code>{hole.command}</code></>}</p>:null
// This-matchup horizon of Moves: the pickup planner's swaps, credited points through the matchup end.
// The best swap leads; the rest of the same ranking opens in a sheet, so one recommendation reads first.
// Inside Moves it sits under Other estimates and the story shows the empty start (`story`).
export function StreamMoves({data,error,now=Date.now(),eye,runs,sim,form,story=false}){
 const result=streamRows(data,now,form),shadow=result.shadow,through=data?.pickup_assessment?.matchup_through||data?.add_plan?.matchup_through,hole=emptyStart(data,now),[lead,...rest]=result.rows,row=c=><StreamRow key={swapKey(c)} c={c} data={data} now={now} eye={eye} runs={runs} sim={sim} hole={hole} shadow={shadow} form={form}/>
 return <><div className="cs-moves-head"><b>Pickups this week</b><small title={shadow?'Credited points this matchup':'Points this matchup, Courtside v2'}>Points</small><small title={`Win-chance change, ${matchupName(result.rows.find(r=>r.assessment?.forecast_version)?.assessment.forecast_version)}`}>Win</small><small className="cs-moves-meta" title={shadow?`Shadow decision support · ${data.pickup_assessment.label} ${data.pickup_assessment.depth_basis}`:undefined}>Gain over keeping your roster · {through?`through ${weekday(through)}`:'matchup end unverified'}</small></div><small className="cs-muted cs-mv-note" title="observed-v1 (owner 2026-11-21): 3+ played games in 15 days; no ESPN term">Values on recent play: halfway between last 5 and season FP per game · ESPN, corrected, for players with fewer games</small>
 {!story&&<EmptyStart hole={hole}/>}
 {result.blockedReason&&<><Blocked reason={`Pickup planner blocked: ${result.blockedReason}`}/><small className="cs-muted">{result.label}</small></>}
 {!data&&!error?<Loading/>:CLOSED.includes(result.reason)&&!error?<span className="cs-muted cs-mv-empty">{result.reason}</span>:result.reason||error?<Blocked reason={result.reason||error}/>:<div className={`cs-streams${shadow?' cs-streams--shadow':''}`}>
 {lead&&row(lead)}{rest.length>0&&<div className="cs-sheetrows cs-mv-more"><SheetRow title="Other pickups" detail="Same ranking, smaller gains" meta={rest.length} sheetTitle={`Other pickups · ${rest.length}`}><div className={`cs-movelist cs-streams${shadow?' cs-streams--shadow':''}`}>{rest.map(row)}</div></SheetRow></div>}
 {!lead&&!hole&&<span className="cs-muted cs-mv-empty">No pickup beats keeping your roster</span>}</div>}</>
}
// The hold list: the players autopilot never drops; every gain on Moves is measured against keeping them.
const HoldList=({data,error})=>!data&&!error?<Loading/>:error?<Blocked reason={error}/>:<><HoldBar bar={data.hold_bar} eye={data.eye_test}/><small className="cs-muted">Every gain on Moves is against keeping this roster. Horizons are never added: rows rank inside their horizon, soonest first.</small></>
// The add lock as words: locked, a countdown, no games or unverified.
const lockText=v=>v==='Locked'?'Locked':v==='—'?'No games':v==='?'?'Lock ?':`Locks in ${v}`
// One story: who's out there, the ways to spend the adds, the one step to do; then the trade ranking.
// The stream ranking (schedule-swap-v2 and form-v1 rows) restates Ways' alternatives, so it waits under
// Other estimates; form-v1 reaches the story only as the pool's Form tag. The pool, hold list and trade
// search are where candidates come from.
// Today's lock counts only on its own Pacific day, so yesterday's stale snapshot still reports.
export default function Moves({radar,radarError,breakouts,eye,autopilot={},simulation}){
 const trades=useAnalyticsFeed('/api/trades'),sync=useAnalyticsFeed('/api/roster-sync').data,replanning=rosterChanged(radar?.add_plan?.roster_ids,sync?.roster_ids),form=useAnalyticsFeed('/api/free-agent-form').data,now=useClock(),deadline=deadlineValue(radar?.roster_deadline,now),adds=addsValue(radar?.rules,radar?.as_of),lock=Date.parse(radar?.roster_deadline?.deadline),stream=streamSection(streamRows(radar,now,form),radarError,lock<=now&&ptDay(lock)===ptDay(now),emptyStart(radar,now))
 return <Card className="cs-moves"><SectionHead title="Moves">{radar?<span className="cs-head-note"><span title={adds.title}>Adds {adds.value}</span><span title={deadline.detail}>{lockText(deadline.value)}</span></span>:!radarError&&<span className="cs-head-note"><Loading/></span>}</SectionHead>
 <div className="cs-movelist"><OutThere radar={radar} eye={eye} breakouts={breakouts} autopilot={autopilot.data} form={form} simulation={simulation}/>{!radar&&radarError&&<Blocked reason={radarError}/>}{replanning?<Blocked reason={REPLANNING}/>:<Ways radar={radar} simulation={simulation} eye={eye} breakouts={breakouts} autopilot={autopilot.data} now={now}/>}<EmptyStart hole={emptyStart(radar,now)}/>
 <TradeMoves data={trades.data} error={trades.error} teams={radar?.teams} roster={radar?.roster_review?.map(p=>p.name)} eye={eye} now={now}/></div>
 <div className="cs-sheetrows">{stream.rows&&<SheetRow title="Other estimates" detail="Pickup planner and form-v1 swaps, against holding" meta={streamRows(radar,now,form).rows.length}><div className="cs-movelist"><StreamMoves data={radar} error={radarError} now={now} eye={eye} runs={autopilot.data?.runs} sim={simulation} form={form} story/></div></SheetRow>}
 <SheetRow id={rowId.pool} title="Free agents" detail="Who's available, waivers, recent drops"><div className="cs-pool">{!radar&&!radarError?<Loading/>:radarError?<Blocked reason={radarError}/>:<><h3>Free agents</h3><FreeAgents data={radar} breakouts={breakouts} eye={eye}/><WaiverList data={radar} now={now}/><RecentDrops data={radar} now={now}/></>}</div></SheetRow>
 <SheetRow id={rowId.hold} title="Players we keep" detail="Autopilot never drops these"><HoldList data={autopilot.data} error={autopilot.error}/></SheetRow>
 <TradeSearch data={trades.data} error={trades.error} now={now}/></div></Card>
}
