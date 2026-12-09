import React from 'react'
import {Card,SectionHead,PlayerChip,WinChart,Blocked,Loading} from './ui'
import {SwingList} from './Swings'
import {AutopilotStats,AutopilotReview} from './Autopilot'
import {estimateTimeline} from './week-view.js'
import {ownMatchupTeams} from './league-view.js'
import {rosterRows,position,lineupView,todayHealth} from './roster-view.js'
import {riskRows} from './risk-view.js'
import {PlayerButton} from './PlayerSheet'
import {NewsTag,AbsenceTag,LimboTag} from './TagEvidence'
import {streamRows,samePackage,autopilotStep} from './home-view.js'
import {statusText,runTime,ptDay,stepWhy,autopilotLine} from './autopilot-view.js'
import {signedFantasy,surname} from './analytics-format.js'
import {SheetRow} from './ui/Sheet'
import {swapSkip} from './swap-view.js'
import StepActions from './StepActions'
import {rowId} from './player-verdict.js'
// Said once for the list instead of on every line that carries them.
const caveats=rows=>[rows.some(r=>r.provisional)&&'Dates are estimates',rows.some(r=>r.eyeTest)&&'▼ trend, not in picks'].filter(Boolean).join(' · ')||undefined
// What threatens today's lineup and the matchup: the odds path, player health and minutes, autopilot.
// Players are today's ESPN roster with today's status; radar adds injury type and exits, so a radar
// failure drops only those lines. Autopilot's step today shows here only when no Moves row is that swap.
export default function Risks({simulation:data,simulationError,radar,radarError,breakouts,eye,today,todayError,autopilot={}}){
 const rows=riskRows(lineupView(today,rosterRows(radar,breakouts,false,'',todayHealth(today))).players,data?.injury_returns,eye?.players),final=!!data?.days?.length&&data.days.every(d=>d.state==='final'),radarMissing=radarError||radar?.error,todayMissing=todayError||!Array.isArray(today?.players)
 const run=autopilotStep(autopilot.data?.runs,radar?.date||(autopilot.data&&ptDay(autopilot.data.as_of))),matched=run&&streamRows(radar).rows.some(c=>samePackage(c.adds||[c.add],c.drops||[c.drop],[run.step.add.id],[run.step.drop.id])),step=run&&!matched,skip=step&&run.status==='shadow_swap'&&swapSkip(run.step)
 return <><Card className="cs-risks"><SectionHead title="Risks"/>
 <SectionHead level={3} title="Win chance this week"/>{!data&&!simulationError?<Loading/>:data?.days?.length?<><WinChart trend={estimateTimeline(data)} teams={ownMatchupTeams(data)} final={final} swings={data.swings}/>{data.swings?.length>0&&<SwingList swings={data.swings}/>}</>:<Blocked reason={simulationError||data?.error||'Waiting for matchup capture'}/>}
 <SectionHead level={3} title="Hurt or slumping" detail={caveats(rows)}/>{radarMissing&&!todayMissing&&<Blocked reason="Radar stale · no injury type or exits"/>}{!today&&!todayError&&!radar&&!radarError?<Loading/>:radarMissing&&todayMissing?<Blocked reason={`ESPN today feed and radar unavailable: ${radarMissing}`}/>:!rows.length?<span className="cs-muted">Nobody hurt or slumping</span>:<ul className="cs-risk-list">{rows.map(r=><li key={r.player.id} className={r.rank===0?'cs-conflict':undefined}><PlayerButton player={r.player}><PlayerChip player={r.player} detail={position(r.player)}/></PlayerButton><span>{r.lines.map(l=><span key={l} className="cs-block">{l}</span>)}{(r.news||r.absence||r.limbo)&&<span className="cs-block">{r.news&&<NewsTag tag={r.news}/>}{r.news&&r.absence&&' '}{r.absence&&<AbsenceTag tag={r.absence}/>}{(r.news||r.absence)&&r.limbo&&' '}{r.limbo&&<LimboTag tag={r.limbo}/>}</span>}</span></li>)}</ul>}
 {/* One row; mode, readiness and FA bias stats plus the full review open in a sheet. */}
 <div className="cs-sheetrows cs-ap-line"><SheetRow id={rowId.autopilot} title="Autopilot" detail={autopilotLine(autopilot.data)??(autopilot.error?'unavailable':'…')}><AutopilotStats data={autopilot.data}/>{step&&<p className="cs-muted cs-note" title={run.reason||undefined}>{skip?`Skip · ${run.step.add.name} for ${run.step.drop.name} · ${skip}`:stepWhy(run)}</p>}<AutopilotReview data={autopilot.data} error={autopilot.error}/></SheetRow></div>{step&&!skip&&<div className="cs-mv cs-ap-step"><small className="cs-mv-cap" title="Today's run. No Moves row is this swap, so it shows here">{runTime(run.recorded_at)} · {statusText(run.status)}{Number.isFinite(run.gain?.pool_x08_step)&&<span title="The gain if free agents are 20% overrated; autopilot's minimum gain must survive it"> · {signedFantasy(run.gain.pool_x08_step)} if FAs overrated</span>}</small><span className="cs-mv-what"><span title={`${run.step.add.name} for ${run.step.drop.name}`}>{surname(run.step.add.name)} for {surname(run.step.drop.name,(today?.players||[]).map(p=>p.name))}</span></span><b title="Step's expected credited points this matchup, add-path-v1">{Number.isFinite(run.gain?.step)?signedFantasy(run.gain.step):'—'}</b><span/></div>}{step&&!skip&&run.status==='shadow_swap'&&<StepActions step={run.step} radar={radar} since={Date.parse(run.recorded_at)||0}/>}
 </Card></>
}
