import React from 'react'
import {PlayerChip,Blocked,Loading} from './ui'
import {SheetRow} from './ui/Sheet'
import AddPlan from './AddPlan'
import {rosterChanged,REPLANNING} from './plan-view.js'
import {PlayerButton} from './PlayerSheet'
import {PlayerAxes} from './AxesStrip'
import {TagEvidence} from './TagEvidence'
import StepActions from './StepActions'
import {poolView,permutations,doStep,oneDecimal} from './moves-view.js'
import {lockLabel} from './step-action.js'
import {signedFantasy,weekday,surname,matchupName} from './analytics-format.js'
import {denyRows,guardedWarnings} from './radar-view.js'
import {planView} from './plan-view.js'
import {rowId} from './player-verdict.js'
const Head=({title,legend})=><div className="cs-story-head"><b>{title}</b>{legend&&<small>{legend}</small>}</div>
const Tag=({t})=><span className={`cs-chip cs-tag${t.tone?` cs-tone--${t.tone}`:''}`} title={t.title}>{t.text}</span>
// 1. Who's out there: free agents and our weakest players on one per-game scale, highest value first.
// Dot and number: autopilot's per-game value; bar: value ± 1 standard error of the last 10 games' mean, squared off where it
// runs past the scale, which fits the values. One row per player with at most one mark; the rest of its tags open with the row.
// Free agents who cannot play sink to the bottom with their return date.
const SHOWN=8
export function OutThere({radar,eye,breakouts,autopilot,form,simulation}){
 const [all,setAll]=React.useState(false)
 const v=poolView(radar,{eye,breakouts,autopilot,form,simulation}),{min,max,ticks}=v.scale,x=n=>`${Math.max(0,Math.min(100,(n-min)/(max-min)*100))}%`
 const rows=all?v.rows:v.rows.slice(0,SHOWN),hidden=v.rows.length-rows.length,grid=ticks.slice(1,-1).map(t=><i key={t} className="cs-range-tick" style={{left:x(t)}}/>)
 return <section className="cs-story"><Head title="Who's out there" legend="Corrected FP/game · games left"/>
 {!radar?<Loading/>:!v.rows.length?<Blocked reason="No corrected values captured"/>:<><ul className="cs-pool-chart">
  {rows.map(r=><li key={r.player.id} className={[r.ours&&'cs-pool-ours',r.mark?.key==='out'&&'cs-pool-out'].filter(Boolean).join(' ')||undefined}><details><summary>
  <PlayerButton player={r.player}><PlayerChip player={r.player} bare/></PlayerButton>
  <span className="cs-pool-who"><b title={r.player.name}>{surname(r.player.name)}</b>{r.mark&&<Tag t={r.mark}/>}</span>
  <b className="cs-pool-value" title={r.source}>{oneDecimal(r.value)}</b><small className="cs-muted">{Number.isFinite(r.gamesLeft)?`${r.gamesLeft} left`:'? left'}</small></summary>
  <div className="cs-pool-spread"><small className="cs-muted">{r.se==null?'Under 3 games · no range':`±1 SE · last ${r.games} played · ${oneDecimal(r.low)}–${oneDecimal(r.high)} FP/game`}</small>
   <span className="cs-range">{grid}{r.se!=null&&<i className={`cs-range-bar${r.low<min?' cs-range-bar--past-min':''}${r.high>max?' cs-range-bar--past-max':''}`} style={{left:x(r.low),width:`calc(${x(r.high)} - ${x(r.low)})`}}/>}<i className="cs-range-dot" style={{left:x(r.value)}}/></span></div>
  {r.tags.length>0&&<span className="cs-pool-tags">{r.tags.map(t=><Tag key={t.key} t={t}/>)}</span>}
  {r.tags.filter(t=>t.evidence).map(t=><TagEvidence key={t.key} tag={t}/>)}
  <PlayerAxes player={r.player}/>
  </details></li>)}</ul>
  {v.rows.length>SHOWN&&<button type="button" className="cs-pool-more" onClick={()=>setAll(!all)}>{all?'Show fewer':`Show ${hidden} more`}</button>}</>}
 </section>
}
const AddDots=({used,left})=><span className="cs-add-dots" aria-label={`${used} used, ${left??'?'} left`}>{Array.from({length:used},(_,i)=><i key={`u${i}`} className="cs-dot cs-dot--used"/>)}{Number.isFinite(left)&&Array.from({length:Math.max(0,left)},(_,i)=><i key={`l${i}`} className="cs-dot"/>)}</span>
// Per day: starts gained as stacked dots (plan), or one dot on a day the swap gains points; ◐ under the day
// when an add plays the second night of a back-to-back (marked, not priced).
const DayDots=({days})=>days?.length?<span className="cs-day-dots">{days.map(d=><span key={d.date} title={`${weekday(d.date)} · ${d.n!=null?`${d.n>0?'+':''}${d.n} starts`:Number.isFinite(d.gained)?`${signedFantasy(d.gained)} pts`:'?'}${d.b2b?.length?` · back-to-back 2nd night: ${d.b2b.join(', ')}`:''}`}><span className="cs-day-stack">{d.n!=null?(d.n>0?Array.from({length:Math.min(d.n,4)},(_,i)=><i key={i} className="cs-dot cs-dot--used"/>):d.n<0?<i className="cs-dot cs-dot--neg"/>:<i className="cs-dot"/>):<i className={`cs-dot${d.gained>0?' cs-dot--used':d.gained<0?' cs-dot--neg':''}`}/>}</span><small>{weekday(d.date).slice(0,2)}</small>{d.b2b?.length>0&&<small className="cs-b2b" aria-label="back-to-back second night">◐</small>}</span>)}</span>:null
const FLAG={guarded:'Guarded',denied:'Denied',fragile:'Fragile',held:'Held',espn:'Do in ESPN'}
// A planned drop from a rotating spot carries its spot number (rotating-spots-v1).
const flagLabel=f=>FLAG[f]||(f.startsWith('spot:')?`Rotating spot ${f.slice(5)}`:f)
const quiet=f=>f==='held'||f==='guarded'||f==='espn'||f.startsWith('spot:')
// 2. Ways to spend your adds: hold, the plan and the best alternatives on one points bar.
export function Ways({radar,simulation,eye,breakouts,autopilot,now}){
 if(!radar)return null
 const v=permutations(radar,simulation,{eye,breakouts,autopilot,now})
 if(v.cards.length===1&&v.cards[0].key==='hold')return null
 return <section className="cs-story"><Head title="Ways to spend your adds" legend={Number.isFinite(v.left)?`${Number.isFinite(v.cap)?`${v.left} of ${v.cap}`:v.left} adds left · pts over holding, this matchup`:'pts over holding, this matchup'}/>
 {v.reason?<Blocked reason={v.reason}/>:<div className="cs-ways">{v.cards.map(c=><div key={c.key} className={`cs-way${c.recommended?' cs-way--pick':''}`}>
  <span className="cs-way-head"><b>{c.label}</b>{c.recommended&&<span className="cs-chip cs-tone--success">Pick</span>}</span>
  {c.players?.length>0&&<span className="cs-way-faces">{c.players.map((s,i)=><span key={i}>{s.drop&&<PlayerChip player={s.drop} bare/>}<i aria-hidden="true">→</i>{s.add&&<PlayerChip player={s.add} bare/>}</span>)}</span>}
  <span className="cs-way-gain"><strong className={c.gain<0?'cs-down':undefined}>{signedFantasy(c.gain)}<small>{c.unit==='/g'?'/g':c.unit==='nw'?' pts next wk':' pts'}</small></strong><span className="cs-way-bar"><i className={c.gain<0?'cs-way-bar--neg':undefined} style={{width:`${c.pct}%`}}/></span></span>
  <AddDots used={c.adds} left={c.left}/><DayDots days={c.days}/>
  <span className="cs-way-foot">{Number.isFinite(c.pp)&&<small title={`Win-chance change, ${matchupName(c.ppVersion)}`}>Win chance {c.pp>=0?'+':''}{c.pp.toFixed(1)} pp</small>}{Number.isFinite(c.starts)&&<small>{c.starts>0?'+':''}{c.starts} starts</small>}{Number.isFinite(c.ros)&&<small title="Rest of season, autopilot's per-game values">{signedFantasy(c.ros)}/g ROS</small>}{c.back&&<small>Back {weekday(c.back)}</small>}{c.flags.map(f=><span key={f} className={`cs-chip${quiet(f)?'':' cs-tone--danger'}`}>{flagLabel(f)}</span>)}</span>
 </div>)}</div>}</section>
}
// The hero owns the decision. The same disclosure holds its actions and the saved path.
export function TodayCall({radar,simulation,eye,rosterIds,now}){
 if(rosterChanged(radar?.add_plan?.roster_ids,rosterIds))return <Blocked reason={REPLANNING}/>
 const d=doStep(radar,simulation,now)
 if(!d)return null
 const later=d.action==='tomorrow',view=planView(radar,simulation,now),deny=denyRows(radar),warn=guardedWarnings(radar)
 const text=d.step?`${surname(d.step.add.name)} for ${surname(d.step.drop.name)}`:'Hold'
 const title=later?'Tonight, for tomorrow':"Today's move"
 const detail=d.step?(later?`Before ${weekday(d.tomorrow)}'s first tip`:Number.isFinite(d.lock)?`Locks ${lockLabel(d.lock,now)}`:null)
  :d.next?`Next: ${weekday(d.next.date)} ${surname(d.next.add.name)} for ${surname(d.next.drop.name)}`
  :d.skipped?'Planned swap skipped':d.locked?'Daily lock passed':view.budget?.remaining===0?'No adds left':view.reason||'No add beats holding'
 const label=[text,detail].filter(Boolean).join(' · ')
 if(!d.step&&!view.steps.length&&!warn.length&&!deny.length)return <div className="cs-today-call"><b>{title}</b><span>{label}</span></div>
 return <div className="cs-sheetrows"><SheetRow id={rowId.todayMove} title={title} detail={label}>
  {d.step&&<StepActions step={d.step} radar={radar} since={Date.parse(radar.add_plan?.as_of)||0} now={now} nextDay={later}/>}
  <AddPlan radar={radar} simulation={simulation} eye={eye} now={now}/>
  {warn.map(w=><p key={w.key} className={`cs-guarded${w.strong?' cs-guarded--strong':''}`} title={w.title}><b>{w.text}</b> <small className="cs-muted">needs your yes</small></p>)}
  {deny.length>0&&<p className="cs-guarded"><b>Never add</b> {deny.map((r,i)=><span key={r.key} title={r.title}>{i?', ':''}{r.text}</span>)}</p>}
 </SheetRow></div>
}
